import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { open as openFile, SeekMode, stat, type FileHandle } from '@tauri-apps/plugin-fs';
import i18n from './i18n';
import type {
  Detection,
  ReceiveTransfer,
  Session,
  Sentry,
} from 'zmodem.js';

const SEND_CHUNK_SIZE = 64 * 1024;

export interface ZmodemTransferCallbacks {
  send(bytes: Uint8Array): boolean;
  waitForSendDrain?(signal?: AbortSignal): Promise<void>;
  writeTerminal(bytes: Uint8Array): void;
  setActive(active: boolean): void;
  notifySuccess(message: string): void;
  notifyError(message: string): void;
  notifyInfo(message: string): void;
}

export interface ZmodemTransferController {
  /** Acknowledge once disk writes from this frame settle; control frames need no wait. */
  consume(bytes: Uint8Array, acknowledge?: () => void): void;
  isActive(): boolean;
  abort(silent?: boolean, protocolError?: unknown): void;
}

function zmodemBasename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts.at(-1) || '';
}

function safeReceivedFilename(name: string): string {
  const leaf = Array.from(zmodemBasename(name), (character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || '<>:"/\\|?*'.includes(character) ? '_' : character;
  }).join('').trim();
  if (!leaf || leaf === '.' || leaf === '..') return 'download';
  return leaf;
}

export const zmodemFilename = {
  basename: zmodemBasename,
  safeReceived: safeReceivedFilename,
};

async function writeChunk(file: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const written = await file.write(chunk.subarray(offset));
    if (written <= 0) throw new Error('Unable to write received file data');
    offset += written;
  }
}

// zmodem.js calls on_input synchronously for each decoded subpacket; it does
// not await callback promises. Batch those subpackets per incoming PTY frame,
// serialize file writes, and let the PTY credit window bound the queue.
class ReceiveWriter {
  private chunks: Uint8Array[] = [];
  tail = Promise.resolve();
  receivedBytes = 0;

  constructor(private file: FileHandle) {}

  append(bytes: number[]) {
    if (bytes.length) {
      this.receivedBytes += bytes.length;
      this.chunks.push(Uint8Array.from(bytes));
    }
  }

  flushFrame(): Promise<void> | undefined {
    if (!this.chunks.length) return;
    const chunks = this.chunks;
    this.chunks = [];
    let data = chunks[0];
    if (chunks.length > 1) {
      data = new Uint8Array(chunks.reduce((n, chunk) => n + chunk.length, 0));
      let at = 0;
      for (const chunk of chunks) {
        data.set(chunk, at);
        at += chunk.length;
      }
    }
    this.tail = this.tail.then(() => writeChunk(this.file, data));
    return this.tail;
  }
}

interface ReceiveState {
  cancel: AbortController;
  writer?: ReceiveWriter;
  sawFin?: boolean;
  released?: boolean;
  finPrefix?: Uint8Array;
  endProtocol?: () => void;
}

async function receiveFile(offer: ReceiveTransfer, state: ReceiveState): Promise<boolean> {
  const { signal } = state.cancel;
  if (signal.aborted) return false;
  const details = offer.get_details();
  const name = safeReceivedFilename(details.name);
  const destination = await saveDialog({
    title: i18n.t('ptyTerminal.zmodem.saveTitle'),
    defaultPath: name,
  });

  if (signal.aborted) return false;
  if (!destination) {
    await offer.skip();
    return false;
  }

  const file = await openFile(destination, { write: true, create: true, truncate: true });
  const writer = new ReceiveWriter(file);
  let cancelWait: () => void = () => {};
  try {
    if (signal.aborted) return false;
    state.writer = writer;
    // accept() in zmodem.js 0.1.10 may stay pending on a cancelled session.
    // Do not keep an open file waiting for ZEOF after a WS close or write error.
    const cancelled = new Promise<void>((resolve) => { cancelWait = resolve; });
    signal.addEventListener('abort', cancelWait, { once: true });
    await Promise.race([
      offer.accept({ on_input(bytes) { writer.append(bytes); } }),
      cancelled,
    ]);
    await writer.tail;
    // zmodem.js verifies ZEOF against the number of parsed bytes, but not
    // against the size originally advertised in ZFILE.
    if (!signal.aborted && details.size !== null && writer.receivedBytes !== details.size) {
      throw new Error(`Received file size mismatch: expected ${details.size}, received ${writer.receivedBytes}`);
    }
    return !signal.aborted;
  } finally {
    signal.removeEventListener('abort', cancelWait);
    if (state.writer === writer) state.writer = undefined;
    // An in-flight write must finish before the handle is closed, even on abort.
    await writer.tail.catch(() => undefined);
    await file.close();
  }
}

// zmodem.js's pending protocol promises may never resolve once a session
// is aborted. Release the upload task (and its local file) on cancellation.
async function untilCancelled<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop = () => {};
  try {
    const cancelled = new Promise<never>((_, reject) => {
      stop = () => reject(new Error('ZMODEM upload cancelled'));
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
    return await Promise.race([promise, cancelled]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

// zmodem.js sends a ZSINIT keepalive every five seconds while a file
// picker is open. send_offer() independently sends a ZSINIT when its
// earlier ZACK hasn't arrived. Closing the picker in that interval can
// therefore produce two ZACKs; the second arrives while waiting for ZRPOS
// and aborts an otherwise healthy upload. Gate the offer on the existing
// keepalive instead of initiating a second one.
class UploadOfferGate {
  private betweenOffers = true;
  private pending?: { ack: Promise<void>; acknowledge(): void };

  allowProtocolSend(bytes: number[]): boolean {
    // zmodem.js 0.1.10 sends a ZSINIT (type 02) as a hex header and its
    // subpacket together. Only inspect it while waiting between offers, not
    // binary file chunks which could happen to start with similar bytes.
    const isZSINIT = bytes.length >= 6 && bytes[0] === 0x2a && bytes[1] === 0x2a
      && bytes[2] === 0x18 && bytes[3] === 0x42 && bytes[4] === 0x30 && bytes[5] === 0x32;
    if (!this.betweenOffers || !isZSINIT) return true;
    if (this.pending) return false;
    let acknowledge = () => {};
    const ack = new Promise<void>(resolve => { acknowledge = resolve; });
    this.pending = { ack, acknowledge };
    return true;
  }

  observeHeader(name?: string) {
    if (name === 'ZACK' && this.pending) {
      const pending = this.pending;
      this.pending = undefined;
      pending.acknowledge();
    }
  }

  async offer(
    session: Session,
    details: Parameters<Session['send_offer']>[0],
    signal: AbortSignal,
  ) {
    if (this.pending) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await untilCancelled(Promise.race([
          this.pending.ack,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Timed out waiting for ZMODEM keepalive acknowledgment')), 15_000);
          }),
        ]), signal);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    }
    signal.throwIfAborted();
    this.betweenOffers = false;
    // No asynchronous gap before send_offer() stops the library keepalive.
    return untilCancelled(session.send_offer(details), signal);
  }

  nextFile() {
    this.betweenOffers = true;
  }
}

interface SendState {
  cancel: AbortController;
  gate: UploadOfferGate;
}

async function sendOneFile(
  session: Session,
  path: string,
  filesRemaining: number,
  bytesRemaining: number,
  state: SendState,
  waitForSendDrain?: (signal?: AbortSignal) => Promise<void>,
): Promise<boolean> {
  const { signal } = state.cancel;
  const info = await stat(path);
  signal.throwIfAborted();
  const transfer = await state.gate.offer(session, {
    name: zmodemBasename(path),
    size: info.size,
    mtime: info.mtime,
    files_remaining: filesRemaining,
    bytes_remaining: bytesRemaining,
  }, signal);
  if (!transfer) return false;

  const file = await openFile(path, { read: true });
  try {
    signal.throwIfAborted();
    const start = Math.min(transfer.get_offset(), info.size);
    if (start > 0) await file.seek(start, SeekMode.Start);
    const drain = async () => {
      await untilCancelled(waitForSendDrain?.(signal) ?? Promise.resolve(), signal);
    };
    let offset = start;
    while (offset < info.size) {
      signal.throwIfAborted();
      const buffer = new Uint8Array(Math.min(SEND_CHUNK_SIZE, info.size - offset));
      const bytesRead = await file.read(buffer);
      signal.throwIfAborted();
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      offset += bytesRead;
      if (offset >= info.size) {
        // The final chunk must earn a writer acknowledgment, too. transfer.end
        // also waits for remote ZRINIT; both are required before advancing.
        const complete = untilCancelled(transfer.end(chunk), signal);
        await Promise.all([complete, drain()]);
      } else {
        transfer.send(chunk);
        await drain();
      }
    }
    if (offset < info.size) throw new Error(`Unexpected end of file while reading ${path}`);
    if (start === info.size) {
      const complete = untilCancelled(transfer.end(), signal);
      await Promise.all([complete, drain()]);
    }
  } finally {
    await file.close();
  }
  return true;
}

async function selectAndSendFiles(
  session: Session,
  state: SendState,
  waitForSendDrain?: (signal?: AbortSignal) => Promise<void>,
): Promise<{ sent: number; skipped: number; cancelled: boolean }> {
  const { signal } = state.cancel;
  const selected = await openDialog({
    title: i18n.t('ptyTerminal.zmodem.selectFilesTitle'),
    multiple: true,
    directory: false,
  });
  signal.throwIfAborted();
  const paths = typeof selected === 'string' ? [selected] : selected ?? [];
  if (paths.length === 0) return { sent: 0, skipped: 0, cancelled: true };

  const infos = await Promise.all(paths.map((path) => stat(path)));
  let bytesRemaining = infos.reduce((total, info) => total + info.size, 0);
  let sent = 0;
  let skipped = 0;
  for (let index = 0; index < paths.length; index += 1) {
    if (
      await sendOneFile(
        session,
        paths[index],
        paths.length - index,
        bytesRemaining,
        state,
        waitForSendDrain,
      )
    ) {
      sent += 1;
    } else {
      skipped += 1;
    }
    state.gate.nextFile();
    bytesRemaining -= infos[index].size;
  }
  signal.throwIfAborted();
  await untilCancelled(session.close(), signal);
  return { sent, skipped, cancelled: false };
}

// lrzsz can finish successfully yet its final "OO" be swallowed by a
// terminal driver as it restores termios. Only recover if there is actual
// terminal output after the CRC-validated ZFIN; binary protocol bytes and
// CAN sequences must still be processed as errors, never as completion.
function ignoredZmodemFlow(byte: number): boolean {
  return byte === 0x11 || byte === 0x13 || byte === 0x91 || byte === 0x93;
}

function exactTerminalSuffix(raw: Uint8Array, parsed: number[]): Uint8Array | undefined {
  // The library strips XON/XOFF and their high-bit forms before parsing.
  // They can also be legitimate UTF-8 continuation bytes after ZFIN. Map
  // back to the original bytes only if the garbage exactly matches the
  // final suffix of the raw frame, ignoring those protocol flow bytes.
  let at = raw.length - 1;
  for (let i = parsed.length - 1; i >= 0; i--) {
    while (at >= 0 && ignoredZmodemFlow(raw[at])) at--;
    if (at < 0 || raw[at] !== parsed[i]) return;
    at--;
  }
  return raw.subarray(at + 1);
}

function terminalTail(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  for (const byte of bytes) {
    if (byte < 32 && byte !== 8 && byte !== 9 && byte !== 10 && byte !== 13 && byte !== 27) {
      return false;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true }).length > 0;
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function createZmodemTransferController(
  callbacks: ZmodemTransferCallbacks,
): Promise<ZmodemTransferController> {
  const zmodem = await import('zmodem.js');
  let activeSession: Session | null = null;
  let activeReceive: ReceiveState | undefined;
  let activeSend: SendState | undefined;

  // Session callbacks can arrive after an abort. Never let a stale session
  // clear the state of a newer transfer that has already started.
  const finish = (session: Session) => {
    if (activeSession !== session) return;
    activeSession = null;
    activeReceive = undefined;
    activeSend = undefined;
    callbacks.setActive(false);
  };

  const fail = (session: Session, error: unknown) => {
    if (activeSession !== session) return;
    activeReceive?.cancel.abort();
    activeSend?.cancel.abort();
    try {
      if (!activeReceive?.released && !session.has_ended()) session.abort();
    } catch (_abortError) {
      // The peer may already have ended the session.
    }
    callbacks.notifyError(i18n.t('ptyTerminal.zmodem.failed', { error: errorMessage(error) }));
    finish(session);
  };

  const handleReceiveSession = (session: Session) => {
    const state: ReceiveState = { cancel: new AbortController() };
    activeReceive = state;
    const received: string[] = [];
    // ZEOF makes the protocol request the next offer immediately, possibly
    // before the preceding destination has flushed or closed. Opening the
    // same selected path for the next file must not race the previous writer.
    let lastFile = Promise.resolve();
    let sessionEnded = false;
    callbacks.notifyInfo(i18n.t('ptyTerminal.zmodem.downloadStarted'));
    session.on('offer', (offer) => {
      lastFile = lastFile.then(() => receiveFile(offer, state))
        .then((saved) => {
          if (saved && !state.cancel.signal.aborted) {
            received.push(safeReceivedFilename(offer.get_details().name));
          }
        })
        .catch((error: unknown) => fail(session, error));
    });
    // The library's receive event is emitted only for a CRC-checked header
    // or subpacket. The ZFIN handler itself must also return successfully;
    // any earlier unexpected header throws and the caller aborts.
    session.on('receive', (event) => {
      if (event.NAME === 'ZFIN') state.sawFin = true;
    });
    state.endProtocol = () => {
      if (sessionEnded) return;
      sessionEnded = true;
      state.released = true;
      void lastFile.then(() => {
        if (received.length > 0 && !state.cancel.signal.aborted) {
          for (const name of received) {
            callbacks.notifySuccess(i18n.t('ptyTerminal.zmodem.fileReceived', { name }));
          }
          callbacks.notifySuccess(i18n.t('ptyTerminal.zmodem.downloadComplete', { count: received.length }));
        }
        finish(session);
      });
    };
    session.on('session_end', () => state.endProtocol?.());
    void session.start().catch((error: unknown) => fail(session, error));
  };

  const handleSendSession = (session: Session) => {
    const state: SendState = { cancel: new AbortController(), gate: new UploadOfferGate() };
    const { cancel } = state;
    activeSend = state;
    let sessionEnded = false;
    callbacks.notifyInfo(i18n.t('ptyTerminal.zmodem.uploadStarted'));
    session.on('receive', event => state.gate.observeHeader(event.NAME));
    session.on('session_end', () => {
      if (sessionEnded) return;
      sessionEnded = true;
      if (session.aborted() && !cancel.signal.aborted) {
        cancel.abort();
        callbacks.notifyError(i18n.t('ptyTerminal.zmodem.failed', { error: 'Peer aborted transfer' }));
      }
      finish(session);
    });
    void selectAndSendFiles(session, state, callbacks.waitForSendDrain)
      .then(({ sent, skipped, cancelled }) => {
        if (cancel.signal.aborted) return;
        if (cancelled) {
          session.abort();
          callbacks.notifyInfo(i18n.t('ptyTerminal.zmodem.cancelled'));
        } else if (skipped > 0) {
          callbacks.notifyInfo(i18n.t('ptyTerminal.zmodem.uploadSkipped', { sent, skipped }));
        } else {
          callbacks.notifySuccess(i18n.t('ptyTerminal.zmodem.uploadComplete', { count: sent }));
        }
      })
      .catch((error: unknown) => fail(session, error));
  };

  // True when the current consume() call entered with an active session.
  // When idle (no ZMODEM session), pty-terminal displays the frame directly
  // BEFORE calling consume(), so echoing here would duplicate output. Echoing
  // must still happen for the frame in which a session ends so the trailing
  // bytes after the ZMODEM "OO" marker are not lost.
  let consumeHadActiveSession = false;
  let postFinGarbage: number[] | undefined;

  const makeSentry = (): Sentry => new zmodem.Sentry({
    to_terminal(octets) {
      if (consumeHadActiveSession && octets.length > 0) {
        if (postFinGarbage && activeReceive?.sawFin && !activeReceive.released) {
          for (const byte of octets) postFinGarbage.push(byte);
        } else {
          callbacks.writeTerminal(Uint8Array.from(octets));
        }
      }
    },
    sender(octets) {
      if (activeSend && !activeSend.gate.allowProtocolSend(octets)) return;
      if (!callbacks.send(Uint8Array.from(octets))) {
        throw new Error(i18n.t('ptyTerminal.zmodem.socketClosed'));
      }
    },
    on_detect(detection: Detection) {
      if (activeSession) {
        detection.deny();
        return;
      }
      const session = detection.confirm();
      activeSession = session;
      callbacks.setActive(true);
      if (detection.get_session_role() === 'receive') {
        handleReceiveSession(session);
      } else {
        handleSendSession(session);
      }
    },
    on_retract() {},
  });

  let sentry = makeSentry();

  const consumeFinTail = (receive: ReceiveState, bytes: Uint8Array, alreadyParsed = false) => {
    // The only protocol bytes left after the checked ZFIN are "OO".
    // Preserve arbitrary terminal bytes after that marker (including
    // UTF-8 continuation bytes which otherwise look like XON/XOFF).
    const tail = receive.finPrefix
      ? Uint8Array.from([...receive.finPrefix, ...bytes])
      : bytes;
    let first = 0;
    while (first < tail.length && ignoredZmodemFlow(tail[first])) first++;
    if (first === tail.length) {
      receive.finPrefix = undefined;
      return;
    }
    let second = first + 1;
    if (tail[first] === 0x4f) {
      while (second < tail.length && ignoredZmodemFlow(tail[second])) second++;
    }
    if (second === tail.length) {
      receive.finPrefix = tail.slice(first, first + 1);
      return;
    }
    const prefix = tail[first];
    const haveOO = prefix === 0x4f && tail[second] === 0x4f;
    const shell = tail.subarray(first);
    if (!haveOO && shell.length < 3 && shell.every(byte => byte === 0x2a)) {
      // A retransmitted ZMODEM header begins with one or two '*'.
      // Wait for the third byte rather than mistaking it for a prompt.
      receive.finPrefix = shell;
      return;
    }
    receive.finPrefix = undefined;
    if (haveOO || terminalTail(shell)) {
      // Valid ZEOF + ZFIN were already handled. Accept the final OO,
      // or evidence that the shell resumed without it. Release local
      // detection without sending CAN into a process that has exited.
      sentry = makeSentry();
      receive.endProtocol?.();
      const trailing = haveOO ? tail.subarray(second + 1) : shell;
      if (trailing.length) callbacks.writeTerminal(trailing);
    } else {
      // Not a terminal tail; let the library reject unexpected/abort
      // bytes rather than hiding an actual protocol failure.
      if (alreadyParsed) throw new Error('Unexpected binary data after ZFIN');
      sentry.consume(tail);
    }
  };

  return {
    consume(bytes, acknowledge) {
      consumeHadActiveSession = activeSession !== null;
      const receive = activeReceive;
      if (receive?.released) {
        // The wire transfer is finished; the disk writer may still be
        // settling. Do not let a stale ZMODEM parser eat real shell output.
        callbacks.writeTerminal(bytes);
        acknowledge?.();
        return;
      }
      if (receive?.sawFin) {
        consumeFinTail(receive, bytes);
        acknowledge?.();
        return;
      }
      // Some peers/PTYs coalesce ZFIN with the returning shell prompt.
      // The library may report the prompt as garbage while keeping the
      // receive state active. Capture it only after the validated ZFIN.
      postFinGarbage = [];
      let coalesced: number[];
      try {
        sentry.consume(bytes);
        coalesced = postFinGarbage;
      } finally {
        postFinGarbage = undefined;
      }
      const session = activeSession;
      const written = activeReceive?.writer?.flushFrame();
      if (activeReceive?.sawFin && coalesced.length) {
        const tail = exactTerminalSuffix(bytes, coalesced);
        if (tail) consumeFinTail(activeReceive, tail, true);
        else callbacks.writeTerminal(Uint8Array.from(coalesced));
      }
      if (session && written) {
        void written.then(acknowledge, (error: unknown) => {
          fail(session, error);
          acknowledge?.();
        });
      } else {
        acknowledge?.();
      }
    },
    isActive() {
      return activeSession !== null;
    },
    abort(silent = true, protocolError) {
      const released = activeReceive?.released;
      activeReceive?.cancel.abort();
      activeSend?.cancel.abort();
      activeReceive = undefined;
      activeSend = undefined;
      const session = activeSession;
      try {
        if (session && !released && !session.has_ended()) session.abort();
      } catch (_error) {
        // Best-effort cleanup during protocol recovery or socket/component teardown.
      }
      activeSession = null;
      callbacks.setActive(false);
      if (session && protocolError !== undefined) {
        callbacks.notifyError(i18n.t('ptyTerminal.zmodem.failed', { error: errorMessage(protocolError) }));
      } else if (!silent && session) {
        callbacks.notifyInfo(i18n.t('ptyTerminal.zmodem.cancelled'));
      }
    },
  };
}
