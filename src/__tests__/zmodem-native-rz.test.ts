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

it.skipIf(process.platform !== 'linux' || !process.env.RSHELL_NATIVE_RZ)(
  'plain rz preserves duplicate/partial files and reports accurate skipped counts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rshell-rz-skip-'));
    const partial = Buffer.from('previous partial');
    const newFile = Buffer.from('new file bytes');
    const { readFile, writeFile } = await import('node:fs/promises');
    await writeFile(join(dir,'existing.bin'),partial);
    io.select.mockResolvedValue(['/virtual/existing.bin','/virtual/new.bin']);
    io.stat.mockResolvedValue({ size: newFile.length, mtime: new Date(2020,0,1) });
    let fileReads = 0;
    io.file.mockClear();
    io.file.mockImplementation(async(path:string)=>{
      expect(path).toBe('/virtual/new.bin');
      return {
        read:async(b:Uint8Array)=>{
          if(fileReads++) return null;
          b.set(newFile);
          return newFile.length;
        },close:async()=>{},
      };
    });
    // Deliberately use plain rz (no -y overwrite flag). A previous partial
    // file is not silently overwritten and the next selected file still sends.
    const rz=spawn('script',['-qefc',
      'stty raw -echo; cd "$RZ_DIR" || exit 1; "$RZ_BIN"; rc=$?; printf "\\n__RZ_SHELL_OK__\\n"; exit "$rc"',
      '/dev/null'],{env:{...process.env,RZ_DIR:dir,RZ_BIN:process.env.RSHELL_NATIVE_RZ}});
    const exited=once(rz,'exit').then(([code])=>code,(error:unknown)=>error);
    rz.stderr.resume();
    rz.stdin.on('error',()=>{});
    const timeout=setTimeout(()=>rz.kill(),25000);
    const errors:string[]=[],info:string[]=[],success:string[]=[];
    let suffix='';
    const note=(bytes:Uint8Array)=>{suffix=(suffix+Buffer.from(bytes).toString('latin1')).slice(-2048)};
    const controller=await createZmodemTransferController({
      send(bytes){if(rz.stdin.destroyed||rz.exitCode!==null)return false;rz.stdin.write(bytes);return true;},
      async waitForSendDrain(){await new Promise<void>((resolve,reject)=>rz.stdin.write(Buffer.alloc(0),err=>err?reject(err):resolve()));},
      setActive(){},writeTerminal:note,
      notifyError:s=>errors.push(s),notifyInfo:s=>info.push(s),notifySuccess:s=>success.push(s),
    });
    try {
      for await(const bytes of rz.stdout) {
        if(!controller.isActive())note(bytes);
        controller.consume(bytes);
      }
      expect(await exited).toBe(0);
      expect(await readFile(join(dir,'existing.bin'))).toEqual(partial);
      expect(await readFile(join(dir,'new.bin'))).toEqual(newFile);
      expect(io.file).toHaveBeenCalledExactlyOnceWith('/virtual/new.bin',{read:true});
      expect(fileReads).toBe(1);
      expect(errors).toEqual([]);
      expect(success).toEqual([]);
      expect(info.join()).toContain('1 sent, 1 skipped');
      expect(suffix).toContain('__RZ_SHELL_OK__');
      expect(controller.isActive()).toBe(false);
    } finally {
      controller.abort();
      clearTimeout(timeout);
      if(rz.exitCode===null)rz.kill();
      await rm(dir,{recursive:true,force:true});
    }
  },30000,
);

it.skipIf(process.platform !== 'linux' || !process.env.RSHELL_NATIVE_RZ)(
  'handles a real delayed picker across ZSINIT/ZACK and two successive plain rz commands on one PTY', async () => {
    const dir=await mkdtemp(join(tmpdir(),'rshell-rz-delayed-'));
    const { readFile, writeFile }=await import('node:fs/promises');
    const original=Buffer.from('partial old content');
    const payload=Buffer.from('newly selected binary');
    await writeFile(join(dir,'duplicate.bin'),original);
    let selectionStarted=0,selectedAfter=0,firstZSINIT=0,firstDone=false,heldAck=false;
    let keepaliveSent!:()=>void;
    const firstKeepalive=new Promise<void>(resolve=>{keepaliveSent=resolve;});
    const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
    io.select.mockReset();
    io.select.mockImplementationOnce(async()=>{
      selectionStarted=Date.now();
      // Wait for the *actual* five-second keepalive. The remote rz will send
      // ZACK; the fixture delays delivery below so selection happens while
      // that acknowledgment is in flight instead of relying on a lucky race.
      await firstKeepalive;
      await sleep(50);
      selectedAfter=Date.now()-selectionStarted;
      return ['/virtual/duplicate.bin'];
    });
    io.select.mockResolvedValueOnce(['/virtual/fresh.bin']);
    io.stat.mockResolvedValue({size:payload.length,mtime:new Date(2020,0,1)});
    io.file.mockClear();
    io.file.mockImplementation(async(path:string)=>{
      expect(path).toBe('/virtual/fresh.bin');
      return {read:async(b:Uint8Array)=>{b.set(payload);return payload.length;},close:async()=>{}};
    });
    const rz=spawn('script',['-qefc',
      'stty raw -echo; cd "$RZ_DIR" || exit 1; "$RZ_BIN"; first=$?; printf "\\n__FIRST_RZ_%s__\\n" "$first"; "$RZ_BIN"; second=$?; printf "\\n__SECOND_RZ_%s__\\n" "$second"; exit "$second"',
      '/dev/null'],{env:{...process.env,RZ_DIR:dir,RZ_BIN:process.env.RSHELL_NATIVE_RZ}});
    const exited=once(rz,'exit').then(([code])=>code,(error:unknown)=>error);
    rz.stderr.resume();
    rz.stdin.on('error',()=>{});
    const timeout=setTimeout(()=>rz.kill(),25000);
    const errors:string[]=[],info:string[]=[],success:string[]=[];
    let suffix='';
    const note=(bytes:Uint8Array)=>{
      suffix=(suffix+Buffer.from(bytes).toString('latin1')).slice(-4096);
      if(suffix.includes('__FIRST_RZ_0__'))firstDone=true;
    };
    const controller=await createZmodemTransferController({
      send(bytes){
        if(rz.stdin.destroyed||rz.exitCode!==null)return false;
        if(!firstDone&&Buffer.from(bytes).subarray(0,6).equals(Buffer.from('**\x18B02','latin1'))){
          firstZSINIT++;
          keepaliveSent();
        }
        rz.stdin.write(bytes);
        return true;
      },
      async waitForSendDrain(){await new Promise<void>((resolve,reject)=>rz.stdin.write(Buffer.alloc(0),err=>err?reject(err):resolve()));},
      setActive(){},writeTerminal:note,notifyError:s=>errors.push(s),
      notifyInfo:s=>info.push(s),notifySuccess:s=>success.push(s),
    });
    try {
      for await(const bytes of rz.stdout) {
        if(!heldAck&&firstZSINIT>0&&Buffer.from(bytes).includes(Buffer.from('**\x18B03','latin1'))){
          heldAck=true;
          await sleep(300);
          expect(selectedAfter).toBeGreaterThanOrEqual(4900);
        }
        if(!controller.isActive())note(bytes);
        controller.consume(bytes);
      }
      expect(await exited).toBe(0);
      expect(heldAck).toBe(true);
      expect(firstZSINIT).toBe(1);
      expect(io.select).toHaveBeenCalledTimes(2);
      expect(io.file).toHaveBeenCalledExactlyOnceWith('/virtual/fresh.bin',{read:true});
      expect(await readFile(join(dir,'duplicate.bin'))).toEqual(original);
      expect(await readFile(join(dir,'fresh.bin'))).toEqual(payload);
      expect(errors).toEqual([]);
      expect(info.join()).toContain('0 sent, 1 skipped');
      expect(success).toHaveLength(1);
      expect(suffix).toContain('__FIRST_RZ_0__');
      expect(suffix).toContain('__SECOND_RZ_0__');
      expect(controller.isActive()).toBe(false);
      console.info('actual plain rz delayed picker', { selectedAfter, firstZSINIT, heldAck, samePty: true });
    } finally {
      controller.abort();
      clearTimeout(timeout);
      if(rz.exitCode===null)rz.kill();
      await rm(dir,{recursive:true,force:true});
    }
  },30000,
);
