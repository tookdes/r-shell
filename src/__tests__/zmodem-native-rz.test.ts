// @vitest-environment node
// Linux opt-in: RSHELL_NATIVE_RZ=/usr/bin/rz pnpm exec vitest run src/__tests__/zmodem-native-rz.test.ts
// Set RSHELL_SZ_STRESS=1 to send 1 GiB + 17 bytes. Ensure TMPDIR has free storage.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createZmodemTransferController } from '../lib/zmodem-transfer';
import { PtyInputBarrier, waitForPtySendCapacity } from '../lib/pty-input';

const io = vi.hoisted(() => ({ file: vi.fn(), select: vi.fn(), stat: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ open: io.file, stat: io.stat, SeekMode: { Start: 0 } }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: io.select }));
it.skipIf(process.platform !== 'linux' || !process.env.RSHELL_NATIVE_RZ)(
  'uploads to lrzsz over a real PTY and retains a usable shell', async () => {
    const large = process.env.RSHELL_SZ_STRESS === '1';
    const size = (large ? 2 ** 30 : 2 ** 21) + 17;
    const dir = await mkdtemp(join(tmpdir(), 'rshell-rz-'));
    const name = 'fixture.bin';
    let sent = 0;
    // A fresh deterministic pseudorandom block per read, not a repeated/zero
    // stream which would hide transfer size under SSH compression.
    let seed = 0x12345678;
    const expected = createHash('sha256');
    const close = vi.fn(async () => {});
    io.select.mockResolvedValue('/virtual/' + name);
    io.stat.mockResolvedValue({ size, mtime: new Date(2020, 0, 1) });
    io.file.mockResolvedValue({
      read: async (b: Uint8Array) => {
        const count = Math.min(b.length, size - sent);
        if (!count) return null;
        for (let n = 0; n < count; n += 4) {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          for (let i = 0; i < 4 && n + i < count; i++) b[n + i] = seed >>> (8 * i);
        }
        expected.update(b.subarray(0,count));
        sent += count;
        return count;
      },
      close,
    });

    const rz = spawn('script', ['-qefc',
      'stty raw -echo; cd "$RZ_DIR" || exit 1; "$RZ_BIN" -b -q; rc=$?; printf "\\n__RZ_SHELL_OK__\\n"; exit "$rc"',
      '/dev/null'], { env: { ...process.env, RZ_DIR: dir, RZ_BIN: process.env.RSHELL_NATIVE_RZ } });
    const exited = once(rz,'exit').then(([code]) => code,(err:unknown)=>err);
    rz.stderr.resume();
    rz.stdin.on('error',()=>{ /* shell exit checked below */ });
    let drainCount = 0;
    // A zero-length write callback queues behind the previous stream writes;
    // this exercises the same ordered acknowledgment frontend contract.
    const barrier = new PtyInputBarrier(id => {
      rz.stdin.write(Buffer.alloc(0), err => {
        drainCount++;
        barrier.acknowledge(id, err?.message);
      });
    });
    void exited.then(() => barrier.cancel('rz exited'));
    const kill = setTimeout(()=>rz.kill(), 566_000);
    const errors:string[] = [], notices:string[]=[];
    let suffix='', highest=0, wireBytes=0;
    const noteOutput=(b:Uint8Array)=> { suffix = (suffix+Buffer.from(b).toString('latin1')).slice(-2048); };
    try {
      const controller = await createZmodemTransferController({
        send(bytes) {
          if(rz.stdin.destroyed || rz.exitCode!==null)return false;
          rz.stdin.write(bytes);
          wireBytes+=bytes.length;
          highest=Math.max(highest,rz.stdin.writableLength);
          return true;
        },
        async waitForSendDrain(signal) {
          const ok=await waitForPtySendCapacity({
            get bufferedAmount(){return rz.stdin.writableLength},
            get readyState(){return rz.stdin.destroyed||rz.exitCode!==null?3:1},
          },{sleep:ms=>new Promise(r=>setTimeout(r,ms))});
          if(!ok)throw Error('PTY closed');
          await barrier.wait(signal);
        },
        setActive(){}, notifyInfo(){},
        writeTerminal:noteOutput,
        notifyError:(s)=>errors.push(s),notifySuccess:(s)=>notices.push(s),
      });
      try {
        for await(const b of rz.stdout) {
          if(!controller.isActive())noteOutput(b);
          controller.consume(b);
        }
        expect(await exited).toBe(0);
        expect(sent).toBe(size);
        expect((await stat(join(dir,name))).size).toBe(size);
        const actual=createHash('sha256');
        for await(const b of createReadStream(join(dir,name)))actual.update(b);
        expect(actual.digest('hex')).toBe(expected.digest('hex'));
        expect(errors).toEqual([]);
        expect(notices).toHaveLength(1);
        expect(close).toHaveBeenCalledOnce();
        expect(suffix).toContain('__RZ_SHELL_OK__');
        expect(controller.isActive()).toBe(false);
        expect(drainCount).toBe(Math.ceil(size / (64 * 1024)));
        console.info('rz result', { size, wireBytes, highest, drainCount });
      } finally {
        controller.abort();
      }
    } finally {
      clearTimeout(kill);
      if(rz.exitCode===null)rz.kill();
      await rm(dir,{recursive:true,force:true});
    }
  },600_000,
);
