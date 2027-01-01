import fs from "node:fs";
import path from "node:path";
import type { BlobStore, LedgerStore, SearchIndex, ThreadLogStore } from "@pitchfork/core";
import { FileBlobStore } from "./blob-store.js";
import { SqliteSearchIndex } from "./search-index.js";
import { SqliteLedgerStore } from "./sqlite-ledger-store.js";
import type { ThreadLogStoreOptions } from "./thread-log-store.js";
import { FileThreadLogStore } from "./thread-log-store.js";

export interface DataStore {
  readonly dataDir: string;
  readonly ledger: LedgerStore;
  readonly threadLogs: ThreadLogStore;
  readonly blobs: BlobStore;
  readonly search: SearchIndex;
  close(): void;
}

export interface OpenDataStoreOptions extends ThreadLogStoreOptions {}

export function openDataStore(dataDir: string, options: OpenDataStoreOptions = {}): DataStore {
  const resolvedDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const ledger = new SqliteLedgerStore(path.join(resolvedDir, "ledger.db"));
  const blobs = new FileBlobStore(resolvedDir);
  const threadLogs = new FileThreadLogStore(resolvedDir, blobs, options);
  const search = new SqliteSearchIndex(path.join(resolvedDir, "search.db"));

  return {
    dataDir: resolvedDir,
    ledger,
    threadLogs,
    blobs,
    search,
    close() {
      search.close();
      ledger.close();
    },
  };
}
