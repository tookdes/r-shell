// @vitest-environment node
// Linux opt-in: RSHELL_NATIVE_SZ=/usr/bin/sz pnpm exec vitest run src/__tests__/zmodem-native-sz.test.ts
// Also set RSHELL_SZ_STRESS=1 for 1 GiB + 17 bytes (sparse source, streaming hash sink).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createZmodemTransferController } from '../lib/zmodem-transfer';

const io = vi.hoisted(() => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ open: io.open }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: io.save }));

it.skipIf(process.platform !== 'linux' || !process.env.RSHELL_NATIVE_SZ)(
  'receives from lrzsz over a live Unix PTY and keeps the shell usable', async () => {
    const size = (process.env.RSHELL_SZ_STRESS === '1' ? 2 ** 30 : 2 ** 21) + 17;
    const dir = await mkdtemp(join(tmpdir(), 'rshell-sz-'));
    const src = join(dir, 'fixture.bin');
    try {
      const source = await open(src, 'wx', 0o600);
      try {
        await source.truncate(size);
        // Include all byte values near both ends, including ZDLE and XON/XOFF.
        const sample = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
        await source.write(sample, 0, sample.length, 0);
        await source.write(sample, 0, sample.length, size - sample.length);
      } finally {
        await source.close();
      }
      const expected = createHash('sha256');
      for await (const b of createReadStream(src)) expected.update(b);
      const actual = createHash('sha256');
      let saved = 0;
      const close = vi.fn(async () => {});
      io.save.mockResolvedValue('/virtual/sink');
      io.open.mockResolvedValue({
        write: async (b: Uint8Array) => { actual.update(b); saved += b.length; return b.length; },
        close,
      });

      // util-linux script allocates a real PTY. Do not send the command marker
      // until sz has returned to the shell; escape input/output via environment.
      const sender = spawn('script', ['-qefc',
        'stty raw -echo; "$SZ_BIN" -b -q "$SZ_SRC"; rc=$?; printf "\\n__SZ_SHELL_OK__\\n"; exit "$rc"',
        '/dev/null'], { env: { ...process.env, SZ_BIN: process.env.RSHELL_NATIVE_SZ, SZ_SRC: src } });
      const exited = once(sender, 'exit').then(([code]) => code, (err: unknown) => err);
      sender.stderr.resume();
      sender.stdin.on('error', () => { /* exit status is checked below */ });
      const timeout = setTimeout(() => sender.kill(), 570_000);
      let suffix = '';
      const noteOutput = (bytes: Uint8Array) => {
        suffix = (suffix + Buffer.from(bytes).toString('latin1')).slice(-128);
      };
      const errors: string[] = [];
      try {
        const receiver = await createZmodemTransferController({
          send(bytes) {
            if (sender.stdin.destroyed || sender.exitCode !== null) return false;
            sender.stdin.write(bytes); return true;
          },
          setActive() {}, notifyInfo() {}, notifySuccess() {},
          writeTerminal: noteOutput, notifyError: (s) => errors.push(s),
        });
        try {
          for await (const bytes of sender.stdout) {
            for (let off = 0; off < bytes.length; off += 16384) {
              const frame = bytes.subarray(off, off + 16384);
              if (!receiver.isActive()) noteOutput(frame);
              await new Promise<void>((resolve) => receiver.consume(frame, resolve));
            }
          }
          expect(await exited).toBe(0);
          expect(saved).toBe(size);
          expect(actual.digest('hex')).toBe(expected.digest('hex'));
          expect(errors).toEqual([]);
          expect(suffix).toContain('__SZ_SHELL_OK__');
          expect(close).toHaveBeenCalledOnce();
          expect(receiver.isActive()).toBe(false);
        } finally {
          receiver.abort();
        }
      } finally {
        clearTimeout(timeout);
        if (sender.exitCode === null) sender.kill();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 600_000,
);
