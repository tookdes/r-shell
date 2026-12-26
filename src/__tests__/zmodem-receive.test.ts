// @vitest-environment node
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createZmodemTransferController } from '../lib/zmodem-transfer';

const io = vi.hoisted(() => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ open: io.open }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: io.save }));

// Use the installed protocol codec, not a mock of offer.accept/on_input.
// CRC32-framed data is generated once; even the optional >1 GiB test never
// builds a whole file or queues more than the real PTY window of two frames.
const { Header, Subpacket, ZDLE } = createRequire(import.meta.url)('zmodem.js/src/zsession');
const esc = new ZDLE({ escape_ctrl_chars: false });
const header = (name: string, ...args: unknown[]): Uint8Array =>
  Uint8Array.from(Header.build(name, ...args).to_hex());
const binary = (name: string, ...args: unknown[]): Uint8Array =>
  Uint8Array.from(Header.build(name, ...args).to_binary32(esc));
const packet = (data: Uint8Array, end = 'no_end_no_ack'): Uint8Array =>
  Uint8Array.from(Subpacket.build(Array.from(data), end).encode32(esc));
const join = (...parts: Uint8Array[]) => Buffer.concat(parts);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function receive(size: number, write: (chunk: Uint8Array) => Promise<number>, close = async () => {}) {
  const file = { write, close: vi.fn(close) };
  io.open.mockResolvedValue(file);
  io.save.mockResolvedValue('/mock/received.bin');
  const errors: string[] = [];
  const notices: string[] = [];
  const terminal: Uint8Array[] = [];
  const zrpos = deferred();
  const controller = await createZmodemTransferController({
    send: (bytes) => {
      if (Buffer.from(bytes).toString('latin1').startsWith('**\x18B09')) zrpos.resolve();
      return true;
    },
    writeTerminal: (bytes) => terminal.push(bytes),
    setActive: () => {}, notifyInfo: () => {},
    notifyError: (message) => errors.push(message), notifySuccess: (message) => notices.push(message),
  });
  controller.consume(header('ZRQINIT'));
  expect(controller.isActive()).toBe(true);
  const credit = vi.fn();
  controller.consume(join(binary('ZFILE'), packet(Buffer.from('received.bin\x00' + size + ' 0 0 0 1 ' + size), 'end_ack')), credit);
  expect(credit).toHaveBeenCalledOnce(); // handshake is never blocked on save / future data
  await zrpos.promise;
  controller.consume(binary('ZDATA', 0));
  return { controller, file, errors, notices, terminal };
}

describe('ZMODEM receive frame credits', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('withholds exactly the two data credits until ordered, full writes finish', async () => {
    const first = deferred();
    const second = deferred();
    const actual: number[] = [];
    let calls = 0;
    const { controller, file } = await receive(6, async (bytes) => {
      // Force both async backpressure and partial writes.
      if (++calls === 1) await first.promise;
      if (calls === 3) await second.promise;
      const n = Math.min(bytes.length, 2);
      actual.push(...bytes.subarray(0, n));
      return n;
    });
    const credit1 = vi.fn(), credit2 = vi.fn();
    controller.consume(join(packet(Uint8Array.of(1)), packet(Uint8Array.of(2, 3))), credit1);
    controller.consume(packet(Uint8Array.of(4, 5, 6), 'end_no_ack'), credit2);
    expect(credit1).not.toHaveBeenCalled();
    expect(credit2).not.toHaveBeenCalled();
    first.resolve();
    await vi.waitFor(() => expect(credit1).toHaveBeenCalledOnce());
    expect(actual).toEqual([1, 2, 3]);
    expect(credit2).not.toHaveBeenCalled();
    second.resolve();
    await vi.waitFor(() => expect(credit2).toHaveBeenCalledOnce());
    expect(actual).toEqual([1, 2, 3, 4, 5, 6]);
    controller.consume(header('ZEOF', 6));
    controller.consume(header('ZFIN'));
    controller.consume(Buffer.from('OO'));
    await vi.waitFor(() => expect(file.close).toHaveBeenCalledOnce());
  });

  it('does not open/truncate the next destination before the previous file closes', async () => {
    const closing = deferred();
    const { controller, file, errors } = await receive(1, async (bytes) => bytes.length, () => closing.promise);
    await new Promise<void>((resolve) => controller.consume(packet(Uint8Array.of(1), 'end_no_ack'), resolve));
    controller.consume(header('ZEOF', 1));
    controller.consume(join(binary('ZFILE'), packet(Buffer.from('received.bin\x001 0 0 0 1 1'), 'end_ack')));
    await vi.waitFor(() => expect(file.close).toHaveBeenCalledOnce());
    expect(io.save).toHaveBeenCalledTimes(1);
    expect(io.open).toHaveBeenCalledTimes(1);
    closing.resolve();
    await vi.waitFor(() => expect(io.open).toHaveBeenCalledTimes(2));
    controller.consume(binary('ZDATA', 0));
    await new Promise<void>((resolve) => controller.consume(packet(Uint8Array.of(2), 'end_no_ack'), resolve));
    controller.consume(header('ZEOF', 1));
    controller.consume(header('ZFIN'));
    controller.consume(Buffer.from('OO'));
    await vi.waitFor(() => expect(controller.isActive()).toBe(false));
    expect(file.close).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([]);
  });

  it('keeps prompt bytes when a real peer finishes ZFIN without emitting OO', async () => {
    const finalWrite = deferred();
    const { controller, file, notices, terminal, errors } = await receive(3, async (bytes) => {
      await finalWrite.promise;
      return bytes.length;
    });
    controller.consume(packet(Uint8Array.of(1, 2, 3), 'end_no_ack'));
    controller.consume(header('ZEOF', 3));
    controller.consume(header('ZFIN'));
    const prompt = Buffer.from('\n云端$ ');
    controller.consume(prompt);
    expect(Buffer.concat(terminal).toString()).toContain('云端$ ');
    expect(controller.isActive()).toBe(true);
    expect(notices).toEqual([]);
    finalWrite.resolve();
    await vi.waitFor(() => expect(controller.isActive()).toBe(false));
    expect(file.close).toHaveBeenCalledOnce();
    expect(errors).toEqual([]);
    expect(notices).toHaveLength(2);
  });

  it('handles a verified ZFIN and terminal prompt coalesced in one PTY frame', async () => {
    const { controller, notices, terminal, errors } = await receive(1, async b => b.length);
    controller.consume(packet(Uint8Array.of(1), 'end_no_ack'));
    controller.consume(header('ZEOF', 1));
    controller.consume(join(header('ZFIN'), Buffer.from('\n云端$ ')));
    await vi.waitFor(() => expect(controller.isActive()).toBe(false));
    expect(Buffer.concat(terminal).toString()).toContain('云端$ ');
    expect(errors).toEqual([]);
    expect(notices).toHaveLength(2);
  });

  it('preserves UTF-8 prompt after OO coalesced with verified ZFIN', async () => {
    const { controller, notices, terminal, errors } = await receive(1, async b => b.length);
    controller.consume(packet(Uint8Array.of(1), 'end_no_ack'));
    controller.consume(header('ZEOF', 1));
    controller.consume(join(header('ZFIN'), Buffer.from('OO云$ ')));
    await vi.waitFor(() => expect(controller.isActive()).toBe(false));
    expect(Buffer.concat(terminal).toString()).toContain('云$ ');
    expect(errors).toEqual([]);
    expect(notices).toHaveLength(2);
  });

  it('handles a fragmented OO marker without swallowing subsequent UTF-8 terminal bytes', async () => {
    const { controller, notices, terminal } = await receive(1, async b => b.length);
    controller.consume(packet(Uint8Array.of(1), 'end_no_ack'));
    controller.consume(header('ZEOF', 1));
    controller.consume(header('ZFIN'));
    controller.consume(Buffer.from('O'));
    expect(controller.isActive()).toBe(true);
    const prompt = Buffer.from('云端$ '); // 云 encodes to E4 BA 91
    controller.consume(Buffer.concat([Buffer.from('O'), prompt]));
    await vi.waitFor(() => expect(controller.isActive()).toBe(false));
    expect(Buffer.concat(terminal).toString()).toContain('云端$ ');
    expect(notices).toHaveLength(2);
  });

  it('does not report success for a short file even after ZEOF and ZFIN', async () => {
    const { controller, errors, notices, file } = await receive(4, async b => b.length);
    controller.consume(packet(Uint8Array.of(1, 2, 3), 'end_no_ack'));
    controller.consume(header('ZEOF', 3));
    controller.consume(header('ZFIN'));
    controller.consume(Buffer.from('\n$ '));
    await vi.waitFor(() => expect(controller.isActive()).toBe(false));
    expect(file.close).toHaveBeenCalledOnce();
    expect(notices).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('expected 4, received 3');
  });

  it('does not interpret binary abort bytes as a successful terminal tail after ZFIN', async () => {
    const { controller, notices } = await receive(1, async b => b.length);
    controller.consume(packet(Uint8Array.of(1), 'end_no_ack'));
    controller.consume(header('ZEOF', 1));
    controller.consume(header('ZFIN'));
    expect(() => controller.consume(Buffer.alloc(5, 0x18))).toThrow();
    controller.abort();
    await Promise.resolve();
    expect(notices).toEqual([]);
  });

  it('immediately aborts a failed disk write and closes the file without waiting for ZEOF', async () => {
    const { controller, errors, file, notices } = await receive(9000, async () => { throw Error('disk full'); });
    const credit = vi.fn();
    controller.consume(packet(Uint8Array.of(1, 2, 3)), credit);
    await vi.waitFor(() => expect(file.close).toHaveBeenCalledOnce());
    expect(controller.isActive()).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('disk full');
    expect(notices).toEqual([]);
    expect(credit).toHaveBeenCalledOnce();
  });

  it('closes the destination on socket/caller abort with an unfinished offer', async () => {
    const { controller, errors, file, notices } = await receive(9000, async (b) => b.length);
    controller.abort();
    await vi.waitFor(() => expect(file.close).toHaveBeenCalledOnce());
    expect(errors).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('streams the entire file through the real decoder, matches SHA-256 and returns to the shell', async () => {
    const long = process.env.RSHELL_SZ_STRESS === '1';
    const blocks = long ? 65536 : 8;
    const payload = Buffer.alloc(8192);
    for (let i = 0; i < payload.length; i++) payload[i] = 48 + i % 71;
    payload[100] = 0x18;
    const ending = Buffer.from('tail-after-limit!');
    const frame = join(packet(payload), packet(payload));
    const size = payload.length * 2 * blocks + ending.length;
    let saved = 0;
    const expected = createHash('sha256'), actual = createHash('sha256');
    const { controller, errors, file, terminal, notices } = await receive(size, async (data) => {
      actual.update(data);
      saved += data.length;
      return data.length;
    });
    let outstanding = 0, credits = 0;
    const feed = (data: Uint8Array) => new Promise<void>((resolve) => {
      if (++outstanding > 2) throw Error('credit window overrun');
      controller.consume(data, () => { --outstanding; ++credits; resolve(); });
    });
    for (let i = 0; i < blocks; i += 2) {
      await Promise.all([feed(frame), feed(frame)]);
      for (let j = 0; j < 4; j++) expected.update(payload);
    }
    await feed(packet(ending, 'end_no_ack'));
    expected.update(ending);
    controller.consume(header('ZEOF', size));
    controller.consume(header('ZFIN'));
    controller.consume(Buffer.from('OO$ '));
    await vi.waitFor(() => expect(controller.isActive()).toBe(false));
    expect(credits).toBe(blocks + 1);
    expect(saved).toBe(size);
    expect(actual.digest('hex')).toBe(expected.digest('hex'));
    expect(errors).toEqual([]);
    expect(file.close).toHaveBeenCalledOnce();
    expect(notices).toHaveLength(2);
    expect(Buffer.concat(terminal).toString()).toContain('$ ');
  }, 300_000);
});
