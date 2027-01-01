import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { asBlobHash, isBlobHash } from "@pitchfork/core";
import type { BlobHash, BlobPutResult, BlobStat, BlobStore } from "@pitchfork/core";

/**
 * Content-addressed binary/text blob store under `<dataDir>/blobs/<sha[0..2]>/<sha>`.
 * Uses atomic temp-file rename so concurrent writers never observe partial files.
 */
export class FileBlobStore implements BlobStore {
  readonly #blobsDir: string;

  constructor(dataDir: string) {
    this.#blobsDir = path.join(path.resolve(dataDir), "blobs");
    fs.mkdirSync(this.#blobsDir, { recursive: true });
  }

  put(data: Uint8Array | string): BlobPutResult {
    const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const hex = crypto.createHash("sha256").update(buffer).digest("hex");
    const blobHash = asBlobHash(`sha256:${hex}`);
    const targetPath = this.#pathForHex(hex);

    if (fs.existsSync(targetPath)) {
      return { blobHash, bytes: buffer.byteLength, created: false };
    }

    const bucketDir = path.dirname(targetPath);
    fs.mkdirSync(bucketDir, { recursive: true });
    const tempPath = path.join(
      bucketDir,
      `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
    );

    try {
      fs.writeFileSync(tempPath, buffer);
      fs.renameSync(tempPath, targetPath);
      return { blobHash, bytes: buffer.byteLength, created: true };
    } catch (error) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // best-effort cleanup of temp file
      }
      if (fs.existsSync(targetPath)) {
        return { blobHash, bytes: buffer.byteLength, created: false };
      }
      throw error;
    }
  }

  get(hash: BlobHash): Buffer | null {
    const targetPath = this.#pathForHash(hash);
    if (!fs.existsSync(targetPath)) {
      return null;
    }
    return fs.readFileSync(targetPath);
  }

  has(hash: BlobHash): boolean {
    return fs.existsSync(this.#pathForHash(hash));
  }

  stat(hash: BlobHash): BlobStat | null {
    const targetPath = this.#pathForHash(hash);
    if (!fs.existsSync(targetPath)) {
      return null;
    }
    const info = fs.statSync(targetPath);
    return { blobHash: hash, bytes: info.size };
  }

  #pathForHash(hash: BlobHash): string {
    if (!isBlobHash(hash)) {
      throw new Error(`Invalid blob hash: ${String(hash)}`);
    }
    const hex = hash.slice("sha256:".length);
    return this.#pathForHex(hex);
  }

  #pathForHex(hex: string): string {
    return path.join(this.#blobsDir, hex.slice(0, 2), hex);
  }
}
