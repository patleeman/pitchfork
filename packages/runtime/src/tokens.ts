import crypto from "node:crypto";
import type { EntryId, OwnerId, ThreadRole } from "@pitchfork/core";

export interface ThreadTokenClaims {
  readonly ownerId: OwnerId;
  readonly role: ThreadRole;
  readonly ownedWikiScopes: readonly string[];
  /** Exact triggering human ledger entry ID for ephemeral concurrent Main fork tokens. */
  readonly triggerEntryId?: EntryId;
  /** True for non-interactive/script tokens that must not inherit an active turn's human message. */
  readonly automated?: boolean;
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Issues cryptographically random per-thread bearer tokens for the Pitchfork MCP server.
 * A leaf worker token can never forge or invoke supervisor tools.
 * Uses O(1) SHA-256 keyed lookup with constant-time hash comparison so high-concurrency
 * automation bursts stay sub-microsecond without holding plaintext tokens in memory.
 */
export class ThreadTokenManager {
  readonly #byHash = new Map<
    string,
    { readonly hashBuf: Buffer; readonly claims: ThreadTokenClaims }
  >();
  readonly #hashesByOwner = new Map<OwnerId, Set<string>>();

  issue(claims: ThreadTokenClaims): string {
    const token = `fk_${crypto.randomBytes(24).toString("hex")}`;
    const hash = hashToken(token);
    this.#byHash.set(hash, { hashBuf: Buffer.from(hash, "hex"), claims });
    let set = this.#hashesByOwner.get(claims.ownerId);
    if (!set) {
      set = new Set();
      this.#hashesByOwner.set(claims.ownerId, set);
    }
    set.add(hash);
    return token;
  }

  verify(token: string): ThreadTokenClaims | null {
    if (!token.startsWith("fk_")) {
      return null;
    }
    const candidateHash = hashToken(token);
    const entry = this.#byHash.get(candidateHash);
    if (!entry) {
      return null;
    }
    const candidateBuf = Buffer.from(candidateHash, "hex");
    if (
      entry.hashBuf.byteLength === candidateBuf.byteLength &&
      crypto.timingSafeEqual(entry.hashBuf, candidateBuf)
    ) {
      return entry.claims;
    }
    return null;
  }

  revokeToken(token: string): void {
    if (!token.startsWith("fk_")) return;
    const hash = hashToken(token);
    const entry = this.#byHash.get(hash);
    if (!entry) return;
    this.#byHash.delete(hash);
    const set = this.#hashesByOwner.get(entry.claims.ownerId);
    if (set) {
      set.delete(hash);
      if (set.size === 0) {
        this.#hashesByOwner.delete(entry.claims.ownerId);
      }
    }
  }

  revokeOwner(ownerId: OwnerId): void {
    const set = this.#hashesByOwner.get(ownerId);
    if (!set) {
      return;
    }
    for (const hash of set) {
      this.#byHash.delete(hash);
    }
    this.#hashesByOwner.delete(ownerId);
  }

  activeCount(): number {
    return this.#byHash.size;
  }
}

const TOP_LEVEL_CATEGORY_DIRS = new Set([
  "/projects/",
  "/domains/",
  "/skills/",
  "/roles/",
  "/monologue/",
]);

/**
 * Computes wiki scopes a supervising thread is allowed to propose edits under.
 * `main` (and top-level `main`-spawned `monologue` supervisors) owns `/` (everywhere).
 * Dispatched `monologue_job` child threads never inherit `/`. A child supervisor
 * owns nested directories of its explicitly mounted project/domain paths (e.g. `/projects/pitchfork/`),
 * or the exact file when mounted directly under a top-level category (never granting blanket write
 * access to `/projects/`, `/domains/`, `/roles/`, or `/monologue/`).
 */
export function deriveOwnedWikiScopes(
  ownerId: OwnerId,
  wikiPaths: readonly string[],
  opts?: { readonly origin?: string; readonly parentId?: OwnerId; readonly role?: string },
): string[] {
  if (
    ownerId === "main" ||
    (opts?.origin === "monologue" && opts.parentId === "main" && opts.role === "supervisor")
  ) {
    return ["/"];
  }
  const scopes = new Set<string>();
  for (const raw of wikiPaths) {
    const normalized = raw.startsWith("/") ? raw : `/${raw}`;
    if (
      normalized === "/root.md" ||
      normalized.startsWith("/roles/") ||
      normalized.startsWith("/monologue/")
    ) {
      continue;
    }
    const dir = normalized.slice(0, normalized.lastIndexOf("/") + 1);
    if (dir.length > 1 && !TOP_LEVEL_CATEGORY_DIRS.has(dir)) {
      scopes.add(dir);
    } else if (normalized.endsWith(".md")) {
      scopes.add(normalized);
    }
  }
  return Array.from(scopes);
}

export function isPathWithinOwnedScopes(wikiPath: string, ownedScopes: readonly string[]): boolean {
  // Fail closed on NUL/control characters anywhere in the path or a scope:
  // prefix matching would otherwise admit e.g. "/projects/alpha/index.md\0".
  const hasControl = (value: string): boolean =>
    [...value].some((ch) => {
      const code = ch.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    });
  if (hasControl(wikiPath) || ownedScopes.some(hasControl)) {
    return false;
  }
  const trimmed = wikiPath.trim();
  if (!trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("//")) {
    return false;
  }
  const parts = trimmed.slice(1).split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    return false;
  }
  for (const scope of ownedScopes) {
    if (scope === "/") {
      return true;
    }
    if (scope.endsWith("/")) {
      if (trimmed.startsWith(scope)) return true;
    } else if (trimmed === scope) {
      return true;
    }
  }
  return false;
}
