/** Browser page memory only; playback, seeks and replay share encoded original bytes. */
import {VideoBlockCache,videoFileLimit} from './video-cache-policy';
import {validateSignedTransferUrl} from './direct-upload-client';
export type VideoAccess={url:string;expiresAt:number};
export type VideoBufferState='buffering'|'retrying'|'complete'|'partial'|'failed';
export type VideoBufferProgress={loadedBytes:number;totalBytes:number};
class TransientVideoRead extends Error {}
/** A cached block is the unit the service worker relays (at most 512 KiB per message). */
export const videoBlockSize=512*1024,videoCacheLimit=videoFileLimit;
/**
 * Wasabi answers each request only after 0.3-0.9 s, so one block per request capped playback near 10 Mbps.
 * One request now covers a span of blocks, each block usable as soon as its bytes arrive, and two background
 * lanes plus the playing position share the browser's six HTTP/1.1 connections per host between two previews.
 */
export const videoSpanBlocks=8,videoBackgroundLanes=2,videoWarmBlocks=16,videoStallMs=30000;
/**
 * One Wasabi connection now and then stalls for half a minute while the others stay fast (measured 2026-12-19: one
 * read took 33.7 s, the 46 around it 0.2-0.9 s). When the player waits on a read that has delivered nothing for
 * 2 x videoSlowMs, it is replaced by a fresh request. A read that is merely slower than the others is kept: on a busy
 * line (measured the same day at 9 Mbps) a fresh request can take over 2.5 s to its first byte, and replacing
 * slower reads there threw away 15 of 25 downloads.
 */
export const videoSlowMs=2500,videoReplacements=3;
const maxSpans=videoBackgroundLanes+1;
type Waiter={promise:Promise<Uint8Array>;resolve:(bytes:Uint8Array)=>void;reject:(error:unknown)=>void;readers:Set<{since:number}>};
function waiter():Waiter{let resolve!:Waiter['resolve'],reject!:Waiter['reject'];const promise=new Promise<Uint8Array>((ok,fail)=>{resolve=ok;reject=fail;});promise.catch(()=>{});return {promise,resolve,reject,readers:new Set()};}
export class VideoBufferStore {
  private access:VideoAccess;
  private object:string;
  private size=0;
  private mime='';
  private etag:string|null=null;
  private blocks=new Map<number,Uint8Array>();
  private pending=new Map<number,Waiter>();
  private active=new Map<AbortController,{claimed:Map<number,Waiter>;done:Promise<void>}>();
  private waitingForSlot=new Set<()=>void>();
  private evicted=new Set<number>();
  private interrupted=false;
  private controller=new AbortController();
  private authorizing:Promise<void>|null=null;
  private lanes=0;
  private loadedBytes=0;
  private cache:VideoBlockCache;
  private identity=crypto.randomUUID();
  private focus=0;
  private fillEnabled=false;
  private cacheKey(index:number){return `${this.identity}:${index}`;}
  constructor(access:VideoAccess,private authorize:()=>Promise<VideoAccess|null>,private onState:(state:VideoBufferState)=>void,private onProgress:(progress:VideoBufferProgress)=>void=()=>{},options:{cache?:VideoBlockCache}={}){
    this.cache=options.cache??new VideoBlockCache();
    const url=new URL(validateSignedTransferUrl(access.url));this.object=url.origin+url.pathname;this.access=access;this.renew(access);
  }
  /** keep: hand the bytes read so far to the next preview of the same file on this page. */
  close(keep=false){
    if(this.controller.signal.aborted)return;
    this.controller.abort();
    for(const owner of this.active.keys())owner.abort();
    for(const wake of this.waitingForSlot)wake();
    for(const value of this.pending.values())value.reject(Error('Closed preview'));
    this.pending.clear();
    if(keep&&this.size)this.cache.keep(this,this.object,{size:this.size,mime:this.mime,etag:this.etag});else this.cache.release(this);
    this.blocks.clear();this.loadedBytes=0;
  }
  private assertOpen(){if(this.controller.signal.aborted)throw Error('Closed preview');}
  renew(access:VideoAccess){
    this.assertOpen();const url=new URL(validateSignedTransferUrl(access.url));
    if(url.origin+url.pathname!==this.object||!Number.isFinite(access.expiresAt)||access.expiresAt<=Date.now()||access.expiresAt>Date.now()+120000){this.close();this.onState('failed');throw Error('Invalid video access');}
    this.access={url:url.href,expiresAt:access.expiresAt};
  }
  async ensureAccess(){
    this.assertOpen();if(Date.now()<this.access.expiresAt-5000)return;
    if(!this.authorizing){
      const signal=this.controller.signal;
      let cancel:()=>void;
      const closed=new Promise<never>((_,reject)=>{cancel=()=>reject(Error('Closed preview'));signal.addEventListener('abort',cancel,{once:true});});
      const request=Promise.resolve().then(()=>{this.assertOpen();return this.authorize();});
      this.authorizing=Promise.race([request,closed]).then(access=>{
        if(!access)throw Error('Video access denied');
        this.renew(access);
      }).catch(error=>{this.readFailure(error);throw error;})
        .finally(()=>{signal.removeEventListener('abort',cancel);this.authorizing=null;});
    }
    await this.authorizing;
    this.assertOpen();
  }
  /** The first block gives size and type; the next few seconds are fetched before the user presses play. */
  async open(){
    // Bytes kept from an earlier preview of this file on this page are reused; every new read still checks size and version.
    const kept=this.cache.take(this.object);
    if(kept){this.size=kept.video.size;this.mime=kept.video.mime;this.etag=kept.video.etag;for(const [index,bytes]of kept.blocks)if(index<this.total())this.remember(index,bytes);this.progress();}
    await this.block(0);this.assertOpen();void this.runFill();
  }
  private readFailure(error:unknown){
    if(!this.controller.signal.aborted){if(error instanceof TransientVideoRead){this.interrupted=true;this.onState('partial');}else{this.close();this.onState('failed');}}
  }
  private waitToRetry(milliseconds:number,signal:AbortSignal){
    return new Promise<void>((resolve,reject)=>{
      if(signal.aborted){reject(new TransientVideoRead('Video retry cancelled'));return;}
      const finish=()=>{signal.removeEventListener('abort',cancel);resolve();};
      const cancel=()=>{clearTimeout(timer);signal.removeEventListener('abort',cancel);reject(new TransientVideoRead('Video retry cancelled'));};
      const timer=setTimeout(finish,milliseconds);signal.addEventListener('abort',cancel,{once:true});
    });
  }
  private total(){return Math.ceil(this.size/videoBlockSize);}
  private blockLength(index:number){return Math.min(videoBlockSize,this.size-index*videoBlockSize);}
  private reclaimSlot(){
    for(const [owner,{claimed}] of this.active){
      if([...claimed.values()].some(value=>value.readers.size))continue;
      owner.abort();
      this.active.delete(owner);
      for(const [key,value] of claimed){
        this.pending.delete(key);
        value.reject(Error('Superseded prefetch'));
      }
      return true;
    }
    return false;
  }
  private async block(index:number,signal?:AbortSignal):Promise<Uint8Array>{
    await this.ensureAccess();
    this.assertOpen();signal?.throwIfAborted();
    this.focus=index;
    // Only live readers can hold all three slots. Reclaim a speculative tail before a seek.
    while(!this.blocks.has(index)&&!this.pending.has(index)&&this.active.size>=maxSpans&&!this.reclaimSlot()){
      await new Promise<void>(resolve=>{
        const wake=()=>{this.waitingForSlot.delete(wake);signal?.removeEventListener('abort',wake);resolve();};
        this.waitingForSlot.add(wake);
        signal?.addEventListener('abort',wake,{once:true});
      });
      this.assertOpen();signal?.throwIfAborted();
      await this.ensureAccess();
      this.assertOpen();signal?.throwIfAborted();
    }
    if(this.size&&this.lanes<videoBackgroundLanes)queueMicrotask(()=>void this.runFill());
    const cached=this.blocks.get(index);if(cached){this.cache.touch(this.cacheKey(index));return cached;}
    // The playing position never queues behind prefetch: a missing block starts its own span at once.
    if(!this.pending.has(index))void this.span(index,false).catch(()=>{});
    const waiting=this.pending.get(index);if(!waiting)throw Error('Video block unavailable');
    const reader={since:Date.now()};
    waiting.readers.add(reader);
    const release=()=>{
      waiting.readers.delete(reader);
      if(!waiting.readers.size)for(const wake of this.waitingForSlot)wake();
    };
    signal?.addEventListener('abort',release,{once:true});
    try{return await waiting.promise;}
    finally{signal?.removeEventListener('abort',release);if(!signal?.aborted)release();}
  }
  /** Claims the missing blocks from `first` (up to one span) and reads them with one Range request. */
  private span(first:number,background=true):Promise<void>{
    let last=first;const limit=this.size?this.total():first+videoSpanBlocks;
    while(last+1<limit&&last+1<first+videoSpanBlocks&&!this.blocks.has(last+1)&&!this.pending.has(last+1)&&(!background||!this.evicted.has(last+1)))last++;
    const claimed=new Map<number,Waiter>();
    for(let index=first;index<=last;index++){const value=waiter();claimed.set(index,value);this.pending.set(index,value);}
    const owner=new AbortController();
    const done=this.readSpan(first,last,claimed,owner.signal).catch(error=>{
      for(const [index,value]of claimed){if(this.pending.get(index)===value)this.pending.delete(index);value.reject(error);}
      if(owner.signal.aborted)return;
      this.readFailure(error);throw error;
    }).finally(()=>{
      if(this.active.delete(owner)&&!background&&this.active.size===videoBackgroundLanes&&this.lanes<videoBackgroundLanes)void this.runFill();
    });
    this.active.set(owner,{claimed,done});
    return done;
  }
  private keep(index:number,bytes:Uint8Array,claimed:Map<number,Waiter>){
    this.assertOpen();
    this.remember(index,bytes);this.progress();
    const value=claimed.get(index);if(value){claimed.delete(index);if(this.pending.get(index)===value)this.pending.delete(index);value.resolve(bytes);}
  }
  private progress(){
    this.onProgress({loadedBytes:this.loadedBytes,totalBytes:this.size});
    if(!this.interrupted){
      if(this.blocks.size===this.total())this.onState('complete');else if(this.lanes)this.onState('buffering');
    }
  }
  private remember(index:number,bytes:Uint8Array){
    this.cache.put(this.cacheKey(index),{owner:this,bytes,index,priority:index===0||index===this.total()-1,evicted:()=>{
      if(!this.blocks.delete(index))return;
      this.loadedBytes-=bytes.byteLength;
      if(this.controller.signal.aborted)return;
      // Two previews share the budget. Never chase an eviction within the same pass.
      if(this.lanes)this.evicted.add(index);
      this.onProgress({loadedBytes:this.loadedBytes,totalBytes:this.size});
      if(!this.interrupted)this.onState('buffering');
    }});
    this.blocks.set(index,bytes);this.loadedBytes+=bytes.byteLength;
  }
  private async readSpan(first:number,last:number,claimed:Map<number,Waiter>,signal:AbortSignal){
    // Retry transient reads only (network, 429, 5xx, a stall), never integrity or authorization failures.
    // A retry resumes at the first block not yet delivered.
    for(let retries=2,replacements=videoReplacements,next=first;;){
      let slow=false;
      try{
        await this.ensureAccess();
        signal.throwIfAborted();
        const start=next*videoBlockSize,end=this.size?Math.min((last+1)*videoBlockSize-1,this.size-1):(last+1)*videoBlockSize-1;
        const controller=new AbortController(),abort=()=>controller.abort();signal.addEventListener('abort',abort,{once:true});
        let timer=setTimeout(abort,videoStallMs);const moving=()=>{clearTimeout(timer);timer=setTimeout(abort,videoStallMs);};
        let lastByteAt=Date.now();
        const watch=setInterval(()=>{
          if(!replacements)return;
          const now=Date.now();
          // A seek can be waiting on a later block of this same sequential read.
          for(const waiting of claimed.values()){
            const oldest=waiting.readers.values().next().value;
            if(oldest&&now-Math.max(oldest.since,lastByteAt)>=2*videoSlowMs){slow=true;abort();return;}
          }
        },250);
        try{
          let response:Response;
          try{response=await fetch(this.access.url,{headers:{Range:`bytes=${start}-${end}`},credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:controller.signal});}
          catch{throw new TransientVideoRead('Video network read failed');}
          if(response.status===429||response.status>=500){await response.body?.cancel();throw new TransientVideoRead('Video provider unavailable');}
          const range=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range')||''),size=range?Number(range[3]):0,mime=(response.headers.get('content-type')||'').split(';')[0],etag=response.headers.get('etag');
          if(response.status!==206||!range||Number(range[1])!==start||Number(range[2])!==Math.min(end,size-1)||!Number.isSafeInteger(size)||size<=0||size>videoCacheLimit||!mime.startsWith('video/')||(this.size&&this.size!==size)||(this.mime&&this.mime!==mime)||(this.size>0&&this.etag!==etag)){
            await response.body?.cancel();throw Error('Unsupported video response');
          }
          signal.throwIfAborted();
          if(!this.size){
            this.size=size;this.mime=mime;this.etag=etag;
            // The first read may claim blocks past the end of a short file.
            for(const [index,value]of claimed)if(index>=this.total()){claimed.delete(index);if(this.pending.get(index)===value)this.pending.delete(index);value.reject(Error('Past the end of the video'));}
          }
          const reader=response.body?.getReader();if(!reader)throw Error('Missing video body');
          const stop=Number(range[2]);let position=start,bytes=new Uint8Array(this.blockLength(next)),offset=0;
          try{
            for(;;){
              let part:ReadableStreamReadResult<Uint8Array>;
              try{part=await reader.read();}catch{throw new TransientVideoRead('Video stream interrupted');}
              signal.throwIfAborted();
              if(part.done)break;moving();lastByteAt=Date.now();
              if(position+part.value.byteLength>stop+1)throw Error('Video range overflow');
              for(let used=0;used<part.value.byteLength;){
                const count=Math.min(bytes.byteLength-offset,part.value.byteLength-used);
                bytes.set(part.value.subarray(used,used+count),offset);offset+=count;used+=count;position+=count;
                if(offset===bytes.byteLength&&position<=stop){this.keep(next,bytes,claimed);next++;bytes=new Uint8Array(this.blockLength(next));offset=0;}
              }
            }
            if(position!==stop+1)throw Error('Truncated video range');
            // Keep the final block pending until EOF validates the range, including on retry.
            this.keep(next,bytes,claimed);
          }catch(error){await reader.cancel().catch(()=>{});throw error;}
          return;
        }finally{clearTimeout(timer);clearInterval(watch);signal.removeEventListener('abort',abort);}
      }catch(error){
        // A slow read is replaced at once on a new connection; it does not use up the retries for failures.
        if(slow&&replacements&&!signal.aborted&&error instanceof TransientVideoRead){replacements--;continue;}
        if(!(error instanceof TransientVideoRead)||!retries||signal.aborted)throw error;
        const delay=retries===2?500:1500;retries--;if(!this.interrupted)this.onState('retrying');await this.waitToRetry(delay,signal);
      }
    }
  }
  /** First missing block to prefetch: ahead of the playing position, then (files that fit) the start, for replay. */
  private nextMissing(){
    if(!this.size||this.interrupted||this.active.size>=maxSpans)return null;
    const total=this.total(),large=this.size>this.cache.limit,from=Math.min(this.focus,total-1);
    const ahead=!this.fillEnabled?videoWarmBlocks:large?Math.max(1,Math.min(128,Math.floor(this.cache.limit/videoBlockSize/2))):total;
    const ranges:[number,number][]=[[from,Math.min(total,from+ahead)]];if(this.fillEnabled&&!large)ranges.push([0,from]);
    for(const [a,b]of ranges)for(let index=a;index<b;index++)if(!this.blocks.has(index)&&!this.pending.has(index)&&!this.evicted.has(index))return index;
    return null;
  }
  private async lane(){
    try{
      for(;;){
        if(this.controller.signal.aborted)return;
        const first=this.nextMissing();if(first===null)return;
        // A transient background failure keeps cached blocks; integrity/authorization failures close the preview.
        try{await this.span(first);}catch{return;}
      }
    }finally{this.lanes--;}
  }
  private runFill(){
    if(this.controller.signal.aborted)return;
    if(!this.lanes){
      this.evicted.clear();
      if(this.nextMissing()===null)return;
      this.onState('buffering');
    }
    // A lane claims its first span before it yields, so the next check sees that span as pending.
    while(!this.controller.signal.aborted&&this.lanes<videoBackgroundLanes&&this.nextMissing()!==null){this.lanes++;void this.lane();}
  }
  /** Prefetches the whole file (or the window ahead, for a file larger than the cache); resolves when those reads end. */
  async fill(){
    this.fillEnabled=true;
    if(this.interrupted&&!this.controller.signal.aborted){
      this.interrupted=false;
      this.onState(this.blocks.size===this.total()?'complete':'buffering');
    }
    this.runFill();
    // A foreground span can free a slot and restart a lane. Include its successors.
    while(this.active.size)await Promise.allSettled([...this.active.values()].map(span=>span.done));
  }
  async response(header:string|null,method='GET'){
    const headers={'cache-control':'private, no-store','x-content-type-options':'nosniff'};try{await this.ensureAccess();}catch{return new Response(null,{status:410,headers});}
    if(!['GET','HEAD'].includes(method))return new Response(null,{status:405,headers});
    const match=header?/^bytes=(\d*)-(\d*)$/.exec(header):null;
    const start=!header?0:match?.[1]?Number(match[1]):match?.[2]?Math.max(0,this.size-Number(match[2])):NaN,end=match?.[1]&&match[2]?Math.min(Number(match[2]),this.size-1):this.size-1;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=this.size||end<start)return new Response(null,{status:416,headers:{...headers,'content-range':`bytes */${this.size}`}});
    let position=start;
    const reader=new AbortController();
    const stream=new ReadableStream<Uint8Array>({pull:async controller=>{
      try{const index=Math.floor(position/videoBlockSize),block=await this.block(index,reader.signal);if(reader.signal.aborted)return;this.assertOpen();const offset=position-index*videoBlockSize,count=Math.min(block.byteLength-offset,end-position+1);
        controller.enqueue(block.slice(offset,offset+count));position+=count;if(position>end)controller.close();
      }catch(error){if(!reader.signal.aborted)controller.error(error);}
    },cancel(){reader.abort();}},{highWaterMark:0});
    return new Response(method==='HEAD'?null:stream,{status:header?206:200,headers:{...headers,'content-type':this.mime,'accept-ranges':'bytes','content-length':String(end-start+1),...(header?{'content-range':`bytes ${start}-${end}/${this.size}`}:{})}});
  }
}
