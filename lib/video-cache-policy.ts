/** Encoded byte budget per page, separate from native decoder memory and file size. */
export const videoFileLimit = 1024 ** 3;
export function readVideoCacheBudget(values:Record<string,string|undefined>={}) {
  const raw=values.LIFEWOOD_VIDEO_CACHE_MIB;
  if(raw!==undefined&&(!/^\d+$/.test(raw)||Number(raw)<32||Number(raw)>512))throw Error('LIFEWOOD_VIDEO_CACHE_MIB must be an integer from 32 to 512');
  return Number(raw??256)*1024**2;
}
type Entry={owner:object;bytes:Uint8Array;priority:boolean;evicted:()=>void;index?:number};
/** Size, type and version of a closed preview's file, so reopening it reuses the bytes it kept. */
export type KeptVideo={size:number;mime:string;etag:string|null};
export class VideoBlockCache {
  private entries=new Map<string,Entry>();
  private bytes=0;
  private kept=new Map<string,{owner:object;video:KeptVideo}>();
  readonly limit:number;
  constructor(limit:number=readVideoCacheBudget()) {this.limit=limit;if(!Number.isSafeInteger(limit)||limit<512*1024)throw Error('Invalid video cache budget');}
  get residentBytes(){return this.bytes;}
  touch(key:string){const value=this.entries.get(key);if(value){this.entries.delete(key);this.entries.set(key,value);}}
  put(key:string,entry:Entry){
    if(entry.bytes.byteLength>this.limit)throw Error('Video block exceeds cache budget');
    this.remove(key);
    while(this.bytes+entry.bytes.byteLength>this.limit){const victim=[...this.entries].find(([,value])=>!value.priority)||this.entries.entries().next().value;if(!victim)throw Error('Video cache accounting failed');this.remove(victim[0]);}
    this.entries.set(key,entry);this.bytes+=entry.bytes.byteLength;
  }
  private remove(key:string){const entry=this.entries.get(key);if(entry){this.entries.delete(key);this.bytes-=entry.bytes.byteLength;entry.evicted();}}
  release(owner:object){for(const [key,entry]of this.entries)if(entry.owner===owner)this.remove(key);}
  /**
   * A closed preview hands its blocks over, under the same page budget, to whoever opens the same file next.
   * They are the first to go when the budget is needed, and the page drops them all on leave or sign-out.
   */
  keep(owner:object,file:string,video:KeptVideo){
    const previous=this.kept.get(file);
    if(previous){
      // Overlapping previews can finish in either order. Only combine blocks of a verified common version.
      const prior=previous.video;
      if(prior.size!==video.size||prior.mime!==video.mime||prior.etag!==video.etag){
        this.release(previous.owner);this.release(owner);return;
      }
      const indices=new Set<number>();
      for(const entry of this.entries.values())if(entry.owner===owner&&entry.index!==undefined)indices.add(entry.index);
      if(!video.etag){
        let count=0;
        for(const entry of this.entries.values())if(entry.owner===previous.owner)count++;
        if(count>=indices.size){this.release(owner);return;}
        this.release(previous.owner);
      }else{
        for(const [key,entry]of this.entries)if(entry.owner===previous.owner&&entry.index!==undefined&&indices.has(entry.index))this.remove(key);
      }
    }
    const holder={};let count=0;
    const gone=()=>{if(--count===0&&this.kept.get(file)?.owner===holder)this.kept.delete(file);};
    // The map evicts from its front: earlier kept files go first, then this one, and only then open previews' blocks.
    const holders=new Set([...this.kept.values()].map(value=>value.owner)),older:[string,Entry][]=[],mine:[string,Entry][]=[],open:[string,Entry][]=[];
    for(const [key,entry]of this.entries){
      if(entry.owner===owner||entry.owner===previous?.owner){mine.push([key,{...entry,owner:holder,priority:false,evicted:gone}]);count++;}
      else (holders.has(entry.owner)?older:open).push([key,entry]);
    }
    this.entries=new Map([...older,...mine,...open]);
    if(count)this.kept.set(file,{owner:holder,video});
  }
  /** Takes back the blocks kept for a file, removed from the budget until the new owner puts them again. */
  take(file:string){
    const kept=this.kept.get(file);if(!kept)return null;this.kept.delete(file);
    const blocks:[number,Uint8Array][]=[];
    for(const [key,entry]of this.entries)if(entry.owner===kept.owner){this.entries.delete(key);this.bytes-=entry.bytes.byteLength;if(entry.index!==undefined)blocks.push([entry.index,entry.bytes]);}
    return blocks.length?{video:kept.video,blocks}:null;
  }
  /** Drops what was kept for one file, or for every file (leaving the page, signing out). */
  dropKept(file?:string){
    for(const [name,{owner}]of [...this.kept])if(file===undefined||name===file){this.release(owner);this.kept.delete(name);}
  }
}
