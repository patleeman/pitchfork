// Ref-counted object URL pool for mounted `::visual{...}` and `::audio{...}` media cards.
// Retains `{ url, mimeType }` per hash so sibling cards sharing a video/audio blob always
// receive its MIME type, aborts in-flight fetches when all consumers unmount, and revokes
// object URLs strictly once refCount reaches zero.

export interface AcquiredBlobMeta {
  readonly url: string;
  readonly mimeType?: string;
}

export interface AcquiredBlobUrl {
  readonly urlPromise: Promise<string>;
  readonly metaPromise: Promise<AcquiredBlobMeta>;
  readonly release: () => void;
}

export interface VisualBlobPool {
  acquire(
    hash: string,
    loadBlob: (hash: string, signal: AbortSignal) => Promise<Blob>,
  ): AcquiredBlobUrl;
  activeCount(): number;
  clear(): void;
}

interface PoolEntry {
  refCount: number;
  url: string | null;
  mimeType?: string;
  settled: boolean;
  disposed: boolean;
  controller: AbortController;
  metaPromise: Promise<AcquiredBlobMeta>;
  urlPromise: Promise<string>;
}

export interface ObjectUrlAdapter {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

const defaultAdapter: ObjectUrlAdapter = {
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => {
    if (typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
  },
};

export function createVisualBlobPool(adapter: ObjectUrlAdapter = defaultAdapter): VisualBlobPool {
  const entries = new Map<string, PoolEntry>();

  const disposeEntry = (key: string, entry: PoolEntry) => {
    if (entry.disposed) return;
    entry.disposed = true;
    if (!entry.settled && !entry.controller.signal.aborted) {
      entry.controller.abort();
    }
    if (entries.get(key) === entry) {
      entries.delete(key);
    }
    if (entry.url !== null) {
      adapter.revokeObjectURL(entry.url);
      entry.url = null;
    }
  };

  return {
    acquire(
      hash: string,
      loadBlob: (hash: string, signal: AbortSignal) => Promise<Blob>,
    ): AcquiredBlobUrl {
      const key = hash.trim();
      let entry = entries.get(key);
      if (entry && !entry.disposed) {
        entry.refCount += 1;
      } else {
        const controller = new AbortController();
        const created: PoolEntry = {
          refCount: 1,
          url: null,
          settled: false,
          disposed: false,
          controller,
          metaPromise: Promise.resolve({ url: "" }),
          urlPromise: Promise.resolve(""),
        };
        const metaPromise = loadBlob(key, controller.signal)
          .then((blob) => {
            created.settled = true;
            const mimeType = blob.type?.trim() || undefined;
            const url = adapter.createObjectURL(blob);
            if (created.disposed || created.refCount <= 0) {
              // Card(s) unmounted before the async fetch completed: revoke immediately.
              adapter.revokeObjectURL(url);
              created.disposed = true;
              if (entries.get(key) === created) entries.delete(key);
              return { url: "", ...(mimeType ? { mimeType } : {}) };
            }
            created.url = url;
            created.mimeType = mimeType;
            return { url, ...(mimeType ? { mimeType } : {}) };
          })
          .catch((err) => {
            created.settled = true;
            disposeEntry(key, created);
            throw err;
          });
        created.metaPromise = metaPromise;
        const urlPromise = metaPromise.then((meta) => meta.url);
        // Prevent unhandled rejection when callers only await one of the sibling promises.
        metaPromise.catch(() => undefined);
        urlPromise.catch(() => undefined);
        created.urlPromise = urlPromise;
        entry = created;
        entries.set(key, entry);
      }

      const boundEntry = entry;
      let released = false;
      return {
        urlPromise: boundEntry.urlPromise,
        metaPromise: boundEntry.metaPromise,
        release: () => {
          if (released) return;
          released = true;
          boundEntry.refCount = Math.max(0, boundEntry.refCount - 1);
          if (boundEntry.refCount === 0) {
            disposeEntry(key, boundEntry);
          }
        },
      };
    },

    activeCount(): number {
      return entries.size;
    },

    clear(): void {
      for (const [key, entry] of Array.from(entries.entries())) {
        disposeEntry(key, entry);
      }
    },
  };
}

export const sharedVisualBlobPool = createVisualBlobPool();
