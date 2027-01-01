import type { ExternalSessionResolver, ProviderAdapter } from "@pitchfork/core";

export class ProviderRegistry {
  readonly #adapters = new Map<string, ProviderAdapter>();
  readonly #externalResolvers: ExternalSessionResolver[] = [];

  register(adapter: ProviderAdapter): void {
    const id = adapter.id();
    if (this.#adapters.has(id)) {
      throw new Error(`Provider already registered: ${id}`);
    }
    this.#adapters.set(id, adapter);
  }

  replace(adapter: ProviderAdapter): void {
    this.#adapters.set(adapter.id(), adapter);
  }

  unregister(id: string): boolean {
    return this.#adapters.delete(id);
  }

  /** Remove only if the registry still holds this exact adapter instance. */
  unregisterInstance(adapter: ProviderAdapter): boolean {
    const id = adapter.id();
    if (this.#adapters.get(id) !== adapter) return false;
    return this.#adapters.delete(id);
  }

  get(id: string): ProviderAdapter {
    const adapter = this.#adapters.get(id);
    if (!adapter) {
      throw new Error(`Unknown provider: ${id}`);
    }
    return adapter;
  }

  has(id: string): boolean {
    return this.#adapters.has(id);
  }

  list(): ProviderAdapter[] {
    return Array.from(this.#adapters.values());
  }

  registerExternalResolver(resolver: ExternalSessionResolver): void {
    this.#externalResolvers.push(resolver);
  }

  findExternalResolver(uri: string): ExternalSessionResolver | null {
    for (const resolver of this.#externalResolvers) {
      if (resolver.canResolve(uri)) {
        return resolver;
      }
    }
    return null;
  }
}
