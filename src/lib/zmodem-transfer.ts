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
  waitForSendDrain?(): Promise<void>;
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
  abort(silent?: boolean): void;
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

  constructor(private file: FileHandle) {}

  append(bytes: number[]) {
    if (bytes.length) this.chunks.push(Uint8Array.from(bytes));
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
    return !signal.aborted;
  } finally {
    signal.removeEventListener('abort', cancelWait);
    if (state.writer === writer) state.writer = undefined;
    // An in-flight write must finish before the handle is closed, even on abort.
    await writer.tail.catch(() => undefined);
    await file.close();
  }
}

async function sendOneFile(
  session: Session,
  path: string,
  filesRemaining: number,
  bytesRemaining: number,
  waitForSendDrain?: () => Promise<void>,
): Promise<boolean> {
  const info = await stat(path);
  const transfer = await session.send_offer({
    name: zmodemBasename(path),
    size: info.size,
    mtime: info.mtime,
    files_remaining: filesRemaining,
    bytes_remaining: bytesRemaining,
  });
  if (!transfer) return false;

  const file = await openFile(path, { read: true });
  const start = Math.min(transfer.get_offset(), info.size);
  try {
    if (start > 0) await file.seek(start, SeekMode.Start);
    let offset = start;
    while (offset < info.size) {
      const buffer = new Uint8Array(Math.min(SEND_CHUNK_SIZE, info.size - offset));
      const bytesRead = await file.read(buffer);
      if (bytesRead === null) break;
      const chunk = buffer.subarray(0, bytesRead);
      offset += bytesRead;
      if (offset >= info.size) {
        // Keep the final packet behind any previously queued WebSocket data.
        // transfer.end() waits for the remote ZRINIT, but the WebSocket send()
        // calls inside zmodem.js are synchronous and otherwise unbounded.
        await waitForSendDrain?.();
        await transfer.end(chunk);
      } else {
        transfer.send(chunk);
        await waitForSendDrain?.();
      }
    }
    if (offset < info.size) throw new Error(`Unexpected end of file while reading ${path}`);
    if (start === info.size) {
      await waitForSendDrain?.();
      await transfer.end();
    }
  } finally {
    await file.close();
  }
  return true;
}

async function selectAndSendFiles(
  session: Session,
  waitForSendDrain?: () => Promise<void>,
): Promise<{ sent: number; cancelled: boolean }> {
  const selected = await openDialog({
    title: i18n.t('ptyTerminal.zmodem.selectFilesTitle'),
    multiple: true,
    directory: false,
  });
  const paths = typeof selected === 'string' ? [selected] : selected ?? [];
  if (paths.length === 0) return { sent: 0, cancelled: true };

  const infos = await Promise.all(paths.map((path) => stat(path)));
  let bytesRemaining = infos.reduce((total, info) => total + info.size, 0);
  let sent = 0;
  for (let index = 0; index < paths.length; index += 1) {
    if (
      await sendOneFile(
        session,
        paths[index],
        paths.length - index,
        bytesRemaining,
        waitForSendDrain,
      )
    ) {
      sent += 1;
    }
    bytesRemaining -= infos[index].size;
  }
  await session.close();
  return { sent, cancelled: false };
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

  // Session callbacks can arrive after an abort. Never let a stale session
  // clear the state of a newer transfer that has already started.
  const finish = (session: Session) => {
    if (activeSession !== session) return;
    activeSession = null;
    activeReceive = undefined;
    callbacks.setActive(false);
  };

  const fail = (session: Session, error: unknown) => {
    if (activeSession !== session) return;
    activeReceive?.cancel.abort();
    try {
      if (!session.has_ended()) session.abort();
    } catch (_abortError) {
      // The peer may already have ended the session.
    }
    callbacks.notifyError(i18n.t('ptyTerminal.zmodem.failed', { error: errorMessage(error) }));
    finish(session);
  };

  const handleReceiveSession = (session: Session) => {
    const state: ReceiveState = { cancel: new AbortController() };
    activeReceive = state;
    let received = 0;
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
            received += 1;
            callbacks.notifySuccess(i18n.t('ptyTerminal.zmodem.fileReceived', {
              name: safeReceivedFilename(offer.get_details().name),
            }));
          }
        })
        .catch((error: unknown) => fail(session, error));
    });
    session.on('session_end', () => {
      if (sessionEnded) return;
      sessionEnded = true;
      void lastFile.then(() => {
        if (received > 0 && !state.cancel.signal.aborted) {
          callbacks.notifySuccess(i18n.t('ptyTerminal.zmodem.downloadComplete', { count: received }));
        }
        finish(session);
      });
    });
    void session.start().catch((error: unknown) => fail(session, error));
  };

  const handleSendSession = (session: Session) => {
    let sessionEnded = false;
    callbacks.notifyInfo(i18n.t('ptyTerminal.zmodem.uploadStarted'));
    session.on('session_end', () => {
      if (sessionEnded) return;
      sessionEnded = true;
      finish(session);
    });
    void selectAndSendFiles(session, callbacks.waitForSendDrain)
      .then(({ sent, cancelled }) => {
        if (cancelled) {
          session.abort();
          callbacks.notifyInfo(i18n.t('ptyTerminal.zmodem.cancelled'));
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

  const sentry: Sentry = new zmodem.Sentry({
    to_terminal(octets) {
      if (consumeHadActiveSession && octets.length > 0) {
        callbacks.writeTerminal(Uint8Array.from(octets));
      }
    },
    sender(octets) {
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

  return {
    consume(bytes, acknowledge) {
      consumeHadActiveSession = activeSession !== null;
      sentry.consume(bytes);
      const session = activeSession;
      const written = activeReceive?.writer?.flushFrame();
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
    abort(silent = true) {
      activeReceive?.cancel.abort();
      activeReceive = undefined;
      const session = activeSession;
      try {
        if (session && !session.has_ended()) session.abort();
      } catch (_error) {
        // Best-effort cleanup during protocol recovery or socket/component teardown.
      }
      activeSession = null;
      callbacks.setActive(false);
      if (!silent && session) callbacks.notifyInfo(i18n.t('ptyTerminal.zmodem.cancelled'));
    },
  };
}
