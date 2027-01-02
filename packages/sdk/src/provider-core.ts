/**
 * Pure (Node-free) provider contract validation and `defineProvider` helper.
 * Shared by both `@pitchfork/sdk` and `@pitchfork/sdk/provider` so the root
 * SDK entry stays free of `node:*` imports.
 */
import type { ProviderAdapter } from "./types.js";

export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

const REQUIRED_PROVIDER_ADAPTER_METHODS = [
  "id",
  "capabilities",
  "health",
  "listModels",
  "startSegment",
  "resumeSegment",
  "sendTurn",
  "steerTurn",
  "resolveInteraction",
  "stopSegment",
] as const;

/** Shared contract check for `defineProvider` and provider extension authors. */
export function assertValidProviderAdapter(adapter: ProviderAdapter, context?: string): string {
  const prefix = context ? `${context}: ` : "";
  if (!adapter || typeof adapter !== "object") {
    throw new Error(`${prefix}Invalid ProviderAdapter: expected an object`);
  }
  const rec = adapter as unknown as Record<string, unknown>;
  for (const method of REQUIRED_PROVIDER_ADAPTER_METHODS) {
    if (typeof rec[method] !== "function") {
      throw new Error(`${prefix}Invalid ProviderAdapter: missing required method '${method}'`);
    }
  }
  const id = adapter.id();
  if (typeof id !== "string" || !PROVIDER_ID_RE.test(id)) {
    throw new Error(`${prefix}Invalid ProviderAdapter id '${String(id)}'`);
  }
  return id;
}

export function defineProvider<T extends ProviderAdapter>(adapter: T): T {
  assertValidProviderAdapter(adapter);
  return adapter;
}
