// @vitest-environment node
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createZmodemTransferController } from '../lib/zmodem-transfer';
const { Header } = createRequire(import.meta.url)('zmodem.js/src/zsession');
const header = (name: string, ...args: unknown[]) =>
  Uint8Array.from(Header.build(name, ...args).to_hex());
const initialRz = Buffer.from('**\x18B0100000023be50\r\x8a\x11', 'latin1');
const path = String.raw`C:\Users\测试\Downloads\archive.zip`;
const secondPath = String.raw`D:\其他目录\second.zip`;
function deferred<T>() {
  let resolve!: (value:T)=>void;
  const promise = new Promise<T>(r=>{resolve=r;});
  return { promise, resolve };
}
async function fixture() {
  const picker = deferred<string[] | null>();
  const invokes = vi.fn(async (command: string, args: Record<string, unknown>) => {
    if(command==='plugin:dialog|open') return picker.promise;
    if(command==='plugin:fs|stat') {
      expect([path,secondPath]).toContain(args.path);
      return {isFile:true,isDirectory:false,isSymlink:false,size:3,mtime:Date.UTC(2026,11,26),atime:null,birthtime:null,readonly:false};
    }
    if(command==='plugin:fs|open') { expect([path,secondPath]).toContain(args.path);return 17; }
    if(command==='plugin:fs|read') {
      const data=new Uint8Array(11);
      data.set([1,2,3]);
      new DataView(data.buffer).setBigUint64(3,3n,false);
      return data.buffer;
    }
    if(command==='plugin:resources|close'||command==='update_menu_language') return undefined;
    throw new Error(`unexpected IPC ${command}`);
  });
  vi.stubGlobal('window',{__TAURI_INTERNALS__:{invoke:invokes}});
  const outbound:Buffer[]=[];
  const errors:string[]=[],successes:string[]=[],infos:string[]=[];
  const controller=await createZmodemTransferController({
    send(bytes){outbound.push(Buffer.from(bytes));return true;},
    waitForSendDrain:async()=>{},
    setActive(){},writeTerminal(){},
    notifyInfo:m=>infos.push(m),notifyError:m=>errors.push(m),notifySuccess:m=>successes.push(m)
  });
  const countHeader=(name:string)=>{
    const prefix=Buffer.from(header(name,...(name==='ZSINIT'?[[]]:[]))).subarray(0,6);
    return outbound.filter(b=>b.subarray(0,prefix.length).equals(prefix)).length;
  };
  return {controller,picker,invokes,outbound,errors,successes,infos,countHeader};
}
const tick = () => vi.advanceTimersByTimeAsync(0);
function offerCount(f: Awaited<ReturnType<typeof fixture>>) {
  return f.outbound.filter(b=>b.subarray(0,5).equals(Buffer.from([0x2a,0x18,0x41,0x18,0x44]))).length;
}
async function ack(f: Awaited<ReturnType<typeof fixture>>) {
  f.controller.consume(header('ZACK',[1,0,0,0]));
  await tick();
}
async function completeFile(f: Awaited<ReturnType<typeof fixture>>) {
  f.controller.consume(header('ZRPOS',0));
  await tick();
  f.controller.consume(initialRz);
  await tick();
}
async function completeSession(f: Awaited<ReturnType<typeof fixture>>) {
  f.controller.consume(header('ZFIN'));
  await tick();
  expect(f.errors).toEqual([]);
  expect(f.controller.isActive()).toBe(false);
}
describe('ZMODEM upload actual Tauri JS IPC wrappers and delayed file picker',()=>{
  afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
  it.each([4900,5000,5100,10000])('does not duplicate ZSINIT when picker closes at %ims while ACK is pending',async(delay)=>{
    vi.useFakeTimers();
    const f=await fixture();
    try {
      f.controller.consume(initialRz);
      await vi.advanceTimersByTimeAsync(delay);
      f.picker.resolve([path]);
      await tick();
      expect(f.countHeader('ZSINIT')).toBe(1);
      expect(offerCount(f)).toBe(0);
      await ack(f);
      expect(offerCount(f)).toBe(1);
      expect(f.outbound.some(b=>b.includes(Buffer.from('archive.zip')))).toBe(true);
      await completeFile(f);
      expect(f.invokes.mock.calls.filter(([c])=>c==='plugin:fs|read')).toHaveLength(1);
      expect(f.invokes.mock.calls.some(([c])=>c==='plugin:resources|close')).toBe(true);
      await completeSession(f);
      expect(f.successes).toHaveLength(1);
    } finally {f.controller.abort();}
  });

  it('uses a keepalive ACK already received before the picker closes',async()=>{
    vi.useFakeTimers();
    const f=await fixture();
    try {
      f.controller.consume(initialRz);
      await vi.advanceTimersByTimeAsync(5000);
      await ack(f);
      await vi.advanceTimersByTimeAsync(100);
      f.picker.resolve([path]);
      await tick();
      expect(f.countHeader('ZSINIT')).toBe(1);
      expect(offerCount(f)).toBe(1);
      await completeFile(f);
      await completeSession(f);
      expect(f.successes).toHaveLength(1);
    } finally {f.controller.abort();}
  });

  it('times out an outstanding keepalive after selecting without silently reporting success',async()=>{
    vi.useFakeTimers();
    const f=await fixture();
    try {
      f.controller.consume(initialRz);
      await vi.advanceTimersByTimeAsync(5000);
      f.picker.resolve([path]);
      await tick();
      await vi.advanceTimersByTimeAsync(15000);
      expect(f.countHeader('ZSINIT')).toBe(1);
      expect(offerCount(f)).toBe(0);
      expect(f.errors.join()).toContain('Timed out waiting');
      expect(f.successes).toEqual([]);
      expect(f.controller.isActive()).toBe(false);
    } finally {f.controller.abort();}
  });

  it('aborts a file selection waiting for acknowledgment without offering a file later',async()=>{
    vi.useFakeTimers();
    const f=await fixture();
    try {
      f.controller.consume(initialRz);
      await vi.advanceTimersByTimeAsync(5000);
      f.picker.resolve([path]);
      await tick();
      f.controller.abort(false);
      await tick();
      expect(offerCount(f)).toBe(0);
      expect(f.successes).toEqual([]);
      expect(f.controller.isActive()).toBe(false);
      expect(f.infos.join()).toContain('cancelled');
    } finally {f.controller.abort();}
  });

  it('reports an unexpected unsolicited duplicate ACK rather than suppressing the protocol failure',async()=>{
    vi.useFakeTimers();
    const f=await fixture();
    try {
      f.controller.consume(initialRz);
      f.picker.resolve([path]);
      await tick();
      await ack(f);
      expect(offerCount(f)).toBe(1);
      try {
        f.controller.consume(header('ZACK',[1,0,0,0]));
        throw new Error('Expected a protocol exception');
      } catch (error) {
        // This is exactly what the PtyTerminal component does on a protocol
        // exception, including the newly visible error instead of silent CAN.
        f.controller.abort(true,error);
      }
      expect(f.errors.join()).toContain('Unhandled header: ZACK');
      expect(f.successes).toEqual([]);
      expect(f.controller.isActive()).toBe(false);
    } finally {f.controller.abort();}
  });

  it.each([{paths:[path],sent:0},{paths:[path,secondPath],sent:1}])(
    'reports 1 remote-skipped file and $sent sent files without marking zero files successful',
    async({paths,sent})=>{
      vi.useFakeTimers();
      const f=await fixture();
      try {
        f.controller.consume(initialRz);
        f.picker.resolve(paths);
        await tick();
        await ack(f);
        expect(offerCount(f)).toBe(1);
        f.controller.consume(header('ZSKIP'));
        await tick();
        if(sent){
          // The library may negotiate escaping anew for the next offer.
          // This is a new, sequential handshake, not a duplicate in flight.
          if (offerCount(f) === 1) await ack(f);
          expect(offerCount(f)).toBe(2);
          expect(f.outbound.some(b=>b.includes(Buffer.from('second.zip')))).toBe(true);
          await completeFile(f);
        }
        await completeSession(f);
        expect(f.invokes.mock.calls.filter(([c])=>c==='plugin:fs|open')).toHaveLength(sent);
        expect(f.successes).toEqual([]);
        expect(f.infos.join()).toContain(`${sent} sent, 1 skipped`);
      } finally {f.controller.abort();}
    },
  );
});
