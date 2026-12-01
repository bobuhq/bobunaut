import { SRGBColorSpace, TextureLoader } from "three";
import type { Texture, WebGLRenderer } from "three";

const MAX_CONCURRENT_LOADS = 2;
const RETRY_DELAYS_MS = [1000, 4000];

type LoadTexture = (url: string) => Promise<Texture>;
type Consumer = (texture: Texture) => void;
type Entry = {
  key: string;
  load: () => Promise<Texture>;
  consumers: Set<Consumer>;
  texture?: Texture;
  loading: boolean;
  failures: number;
  retry?: ReturnType<typeof setTimeout>;
};

export class MarsCreativeTextureCache {
  private readonly entries = new Map<string, Entry>();
  private readonly queue = new Set<Entry>();
  private loading = 0;
  private drainScheduled = false;

  constructor(private readonly loadTexture: LoadTexture) {}

  acquire(url: string, onReady: Consumer, load?: () => Promise<Texture>, key = url): () => void {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { key, load: load ?? (() => this.loadTexture(url)), consumers: new Set(), loading: false, failures: 0 };
      this.entries.set(key, entry);
    }

    // After the automatic retries are exhausted, a newly visible consumer
    // may try again even if an existing consumer still holds a lease.
    if (!entry.loading && !entry.texture && entry.retry === undefined && !this.queue.has(entry)) {
      entry.failures = 0;
      this.queue.add(entry);
      this.scheduleDrain();
    }

    const consumer: Consumer = (texture) => onReady(texture);
    entry.consumers.add(consumer);
    if (entry.texture) consumer(entry.texture);

    return () => {
      if (!entry.consumers.delete(consumer) || entry.consumers.size) return;
      // TextureLoader cannot abort. Keep the slot and URL until it settles, so a
      // returning consumer can reuse the request and the concurrency cap holds.
      if (entry.loading) return;
      this.entries.delete(key);
      this.queue.delete(entry);
      clearTimeout(entry.retry);
      entry.texture?.dispose();
    };
  }

  private scheduleDrain() {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    // Collect all visibility changes from the frame before starting queued work.
    queueMicrotask(() => {
      this.drainScheduled = false;
      for (const entry of this.queue) {
        if (this.loading >= MAX_CONCURRENT_LOADS) break;
        this.queue.delete(entry);
        entry.loading = true;
        this.loading++;
        void this.load(entry);
      }
    });
  }

  private async load(entry: Entry) {
    let texture: Texture | undefined;
    try {
      texture = await entry.load();
    } catch {
      const delay = RETRY_DELAYS_MS[entry.failures++];
      if (entry.consumers.size && delay !== undefined) {
        entry.retry = setTimeout(() => {
          entry.retry = undefined;
          this.queue.add(entry);
          this.scheduleDrain();
        }, delay);
      }
    } finally {
      entry.loading = false;
      this.loading--;
      this.scheduleDrain();
    }

    if (!entry.consumers.size) {
      this.entries.delete(entry.key);
      texture?.dispose();
      return;
    }

    if (texture) {
      entry.texture = texture;
      for (const consumer of [...entry.consumers]) {
        if (entry.consumers.has(consumer)) consumer(texture);
      }
    }
  }
}

const rendererCaches = new WeakMap<WebGLRenderer, MarsCreativeTextureCache>();

export function getMarsCreativeTextureCache(renderer: WebGLRenderer) {
  let cache = rendererCaches.get(renderer);
  if (!cache) {
    const loader = new TextureLoader();
    cache = new MarsCreativeTextureCache((url) => new Promise((resolve, reject) => {
      const texture = loader.load(url, resolve, undefined, (error) => {
        texture.dispose();
        reject(error);
      });
      texture.colorSpace = SRGBColorSpace;
    }));
    rendererCaches.set(renderer, cache);
  }
  return cache;
}
