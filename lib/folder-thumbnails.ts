import { MediaSlots } from "./media-slots";

type Cover = {url: string; expiresAt: number; bytes: number};
/** One background read at a time. Only small copies of successfully authorized
 * images are retained, up to the earlier of signed expiry and a minute. */
export class FolderThumbnails {
  readonly slots = new MediaSlots(1);
  private entries = new Map<string,Cover>();
  private bytes = 0;
  generation = 0;
  get(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= Date.now()+2000) { this.drop(key); return; }
    return entry;
  }
  remember(key: string, url: string, expiresAt: number, generation: number, image: HTMLImageElement) {
    if (generation !== this.generation || !Number.isFinite(expiresAt) || expiresAt <= Date.now()+2000 || this.get(key)) return;
    const entry = {url,expiresAt:Math.min(expiresAt,Date.now()+60_000),bytes:0};
    this.entries.set(key,entry);
    this.trim();
    try {
      const canvas = document.createElement("canvas");
      const ratio = Math.min(1,256 / Math.max(image.naturalWidth,image.naturalHeight,1));
      canvas.width = Math.max(1,Math.round(image.naturalWidth*ratio));
      canvas.height = Math.max(1,Math.round(image.naturalHeight*ratio));
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(image,0,0,canvas.width,canvas.height);
      canvas.toBlob(blob => {
        if (!blob || this.get(key) !== entry || blob.size > 128*1024) return;
        entry.url = URL.createObjectURL(blob);
        entry.bytes = blob.size;
        this.bytes += blob.size;
        this.trim();
      },"image/webp",0.8);
    } catch { /* Retain the expiring authorized URL when pixels cannot be copied. */ }
  }
  private trim() {
    for (const key of this.entries.keys()) {
      if (this.entries.size <= 64 && this.bytes <= 2*1024*1024) break;
      this.drop(key);
    }
  }
  private drop(key: string) {
    const prior = this.entries.get(key);
    if (prior?.bytes) {URL.revokeObjectURL(prior.url); this.bytes -= prior.bytes;}
    this.entries.delete(key);
  }
  clear() {
    this.generation++;
    for (const key of this.entries.keys()) this.drop(key);
  }
}
