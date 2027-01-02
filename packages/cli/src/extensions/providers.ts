import fs from "node:fs";
import path from "node:path";
import type { ExtensionViewItem, ExtensionViewPayload, ProviderAdapter } from "@pitchfork/core";
import {
  ACP_REGISTRY_MAX_BYTES,
  ACP_REGISTRY_URL,
  AcpProviderAdapter,
  type AcpRegistryEntry,
  ALLOWED_VERSION_PROBE_BINARIES,
  AntigravityProviderAdapter,
  acpAdapterForEntry,
  buildProviderCatalog,
  ClaudeCodeProviderAdapter,
  CodexProviderAdapter,
  checkProviderUpdates,
  DEFAULT_UPDATE_CACHE_TTL_MS,
  DEFAULT_UPDATE_CHECK_COOLDOWN_MS,
  type ExecFileRunner,
  executeProviderPackageAction,
  GENERIC_RUNNER_BINARIES,
  getBundledAcpRegistryEntries,
  type InstallOrUpdateResult,
  isSafeBinaryBasename,
  isSafeRegistryCommand,
  KNOWN_ACP_AGENTS,
  loadAcpRegistry,
  OpencodeProviderAdapter,
  PiProviderAdapter,
  type ProviderCatalogEntry,
  type ProviderInstalledInfo,
  type ProviderUpdatesReport,
  parseAcpRegistryDocument,
  probeCliVersion,
  readUpdateCache,
  type UpstreamFetchFn,
  writeUpdateCache,
} from "@pitchfork/providers";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";
import type { SettingsStore } from "../settings.js";
import {
  type DetectHarnessesOptions,
  detectInstalledAcpHarnesses,
  resolveInstalledBinary,
  SUPPORTED_HARNESSES,
} from "../setup.js";

export interface BuildDefaultAdaptersOptions {
  readonly providerSettings?: Readonly<Record<string, { readonly enabled?: boolean }>>;
  readonly detectOptions?: DetectHarnessesOptions;
  /** Optional ACP Registry entries so all enabled registry providers are restored on startup. */
  readonly acpEntries?: readonly AcpRegistryEntry[];
}

/**
 * Builds Pitchfork's default local provider adapters (5 native harnesses + generic
 * ACP + installed/enabled built-in ACP entries + explicitly enabled ACP registry entries).
 * Shared by both `createDefaultProviderRegistry` and the built-in `providers` extension.
 */
export function buildDefaultProviderAdapters(
  options: BuildDefaultAdaptersOptions = {},
): readonly ProviderAdapter[] {
  const adapters: ProviderAdapter[] = [
    new PiProviderAdapter(),
    new CodexProviderAdapter(),
    new AntigravityProviderAdapter(),
    new OpencodeProviderAdapter(),
    new ClaudeCodeProviderAdapter(),
    new AcpProviderAdapter(),
  ];
  const registeredIds = new Set(adapters.map((a) => a.id()));

  const installedAcpById = new Map(
    detectInstalledAcpHarnesses(options.detectOptions)
      .filter((entry) => entry.installed && entry.binaryPath)
      .map((entry) => [entry.id, entry.binaryPath!] as const),
  );

  for (const entry of KNOWN_ACP_AGENTS) {
    const userSetting = options.providerSettings?.[entry.id];
    const explicitlyEnabled = userSetting?.enabled === true;
    const explicitlyDisabled = userSetting?.enabled === false;
    if (explicitlyDisabled) continue;
    // Skip duplicating native `opencode` unless `acp-opencode` is explicitly enabled.
    if (entry.id === "acp-opencode") {
      if (explicitlyEnabled) {
        const resolvedOpencode = resolveInstalledBinary(
          entry.command.command,
          options.detectOptions,
        );
        const entryToRegister =
          resolvedOpencode !== undefined
            ? { ...entry, command: { ...entry.command, command: resolvedOpencode } }
            : entry;
        adapters.push(acpAdapterForEntry(entryToRegister));
        registeredIds.add(entry.id);
      }
      continue;
    }
    const resolvedBinary = installedAcpById.get(entry.id);
    if (resolvedBinary !== undefined || explicitlyEnabled) {
      const entryToRegister =
        resolvedBinary !== undefined
          ? { ...entry, command: { ...entry.command, command: resolvedBinary } }
          : entry;
      adapters.push(acpAdapterForEntry(entryToRegister));
      registeredIds.add(entry.id);
    }
  }

  // Restore explicitly enabled ACP registry providers across restarts (keeping source: "registry").
  const nativeIds = new Set<string>(SUPPORTED_HARNESSES.map((h) => h.id));
  const registryPool = options.acpEntries ?? getBundledAcpRegistryEntries();
  for (const rawEntry of registryPool) {
    const normId = nativeIds.has(rawEntry.id) ? `acp-${rawEntry.id}` : rawEntry.id;
    if (registeredIds.has(normId)) continue;
    const userSetting =
      options.providerSettings?.[normId] ?? options.providerSettings?.[rawEntry.id];
    if (userSetting?.enabled !== true) continue;
    const entryToRegister: AcpRegistryEntry = { ...rawEntry, id: normId, source: "registry" };
    if (!isSafeRegistryCommand(entryToRegister)) continue;
    try {
      adapters.push(acpAdapterForEntry(entryToRegister));
      registeredIds.add(normId);
    } catch (err) {
      console.warn(
        `[providers] skipped unsafe enabled ACP registry entry '${normId}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return adapters;
}

export interface ProviderCatalogServiceOptions {
  readonly dataDir: string;
  readonly settings: SettingsStore;
  readonly detectOptions?: DetectHarnessesOptions;
  readonly fetcher?: UpstreamFetchFn;
  readonly runner?: ExecFileRunner;
  readonly offline?: boolean;
  readonly acpRegistryUrl?: string;
  readonly cacheTtlMs?: number;
  readonly refreshCooldownMs?: number;
  /** Looks up which extension registered each active provider adapter ID. */
  readonly getExtensionProviders?: () => readonly {
    readonly id: string;
    readonly extensionId: string;
  }[];
  /** Optional callback to dynamically register a newly installed ACP adapter live. */
  readonly onRegisterAdapter?: (adapter: ProviderAdapter) => void;
  /** Optional callback to check if a provider ID is currently registered. */
  readonly hasRegisteredProvider?: (id: string) => boolean;
}

export interface CatalogSnapshot {
  readonly providers: readonly ProviderCatalogEntry[];
  readonly updatedAt: string;
  readonly source: "live" | "cache" | "snapshot";
  readonly updateCount: number;
  readonly registryUrl: string;
}

export interface UpdatesSnapshot extends ProviderUpdatesReport {
  readonly checking: boolean;
}

const NATIVE_BINARY_BY_ID: ReadonlyMap<string, string> = new Map(
  SUPPORTED_HARNESSES.map((h) => [h.id as string, h.binary] as const),
);
const KNOWN_ACP_BY_ID: ReadonlyMap<string, AcpRegistryEntry> = new Map(
  KNOWN_ACP_AGENTS.map((a) => [a.id, a] as const),
);

function isAllowlistedProbeBinary(binary: string): boolean {
  return (
    isSafeBinaryBasename(binary) &&
    !GENERIC_RUNNER_BINARIES.has(binary.toLowerCase()) &&
    ALLOWED_VERSION_PROBE_BINARIES.has(binary)
  );
}

/** Synchronously loads validated cached ACP registry entries (if present) for startup restoration. */
export function loadCachedAcpEntriesForStartup(dataDir: string): readonly AcpRegistryEntry[] {
  const cachePath = path.join(dataDir, "cache", "acp-registry.json");
  try {
    const stat = fs.statSync(cachePath);
    if (!stat.isFile() || stat.size > ACP_REGISTRY_MAX_BYTES) return [];
    const raw = fs.readFileSync(cachePath, "utf8");
    return parseAcpRegistryDocument(JSON.parse(raw) as unknown);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      console.warn(
        `[providers] could not read cached ACP registry for startup: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return [];
  }
}

export class ProviderCatalogService {
  readonly #dataDir: string;
  readonly #cacheDir: string;
  readonly #updateCachePath: string;
  readonly #settings: SettingsStore;
  readonly #detectOptions: DetectHarnessesOptions;
  readonly #fetcher?: UpstreamFetchFn;
  readonly #runner?: ExecFileRunner;
  readonly #offline: boolean;
  readonly #acpRegistryUrl: string;
  readonly #cacheTtlMs: number;
  readonly #refreshCooldownMs: number;
  readonly #getExtensionProviders?: () => readonly {
    readonly id: string;
    readonly extensionId: string;
  }[];
  #onRegisterAdapter?: (adapter: ProviderAdapter) => void;
  readonly #hasRegisteredProvider?: (id: string) => boolean;

  #acpEntries: readonly AcpRegistryEntry[] = getBundledAcpRegistryEntries();
  #acpSource: "live" | "cache" | "snapshot" = "snapshot";
  #acpLoadedAt = 0;
  #lastUpdates: ProviderUpdatesReport | null = null;
  #lastCheckStartedAt = 0;
  #checkingPromise: Promise<ProviderUpdatesReport> | null = null;
  #inFlightMutating = new Map<string, Promise<InstallOrUpdateResult>>();
  #versionProbeCache = new Map<string, { readonly version?: string; readonly at: number }>();

  constructor(options: ProviderCatalogServiceOptions) {
    this.#dataDir = options.dataDir;
    this.#cacheDir = path.join(this.#dataDir, "cache");
    this.#updateCachePath = path.join(this.#cacheDir, "provider-updates.json");
    this.#settings = options.settings;
    this.#detectOptions = options.detectOptions ?? {};
    if (options.fetcher) this.#fetcher = options.fetcher;
    if (options.runner) this.#runner = options.runner;
    this.#offline = options.offline === true;
    this.#acpRegistryUrl = options.acpRegistryUrl ?? ACP_REGISTRY_URL;
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_UPDATE_CACHE_TTL_MS;
    this.#refreshCooldownMs = options.refreshCooldownMs ?? DEFAULT_UPDATE_CHECK_COOLDOWN_MS;
    if (options.getExtensionProviders) {
      this.#getExtensionProviders = options.getExtensionProviders;
    }
    if (options.onRegisterAdapter) this.#onRegisterAdapter = options.onRegisterAdapter;
    if (options.hasRegisteredProvider) {
      this.#hasRegisteredProvider = options.hasRegisteredProvider;
    }
  }

  /** Binds adapter registration to the owning `providers` extension API (for cleanup & ownership tracking). */
  setAdapterRegistrar(registrar: (adapter: ProviderAdapter) => void): void {
    this.#onRegisterAdapter = registrar;
  }

  getStartupAcpEntries(): readonly AcpRegistryEntry[] {
    const cached = loadCachedAcpEntriesForStartup(this.#dataDir);
    const bundled = getBundledAcpRegistryEntries();
    const seen = new Set<string>();
    const out: AcpRegistryEntry[] = [];
    for (const entry of [...cached, ...bundled]) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
    return out;
  }

  getCachedUpdateByProviderId(): Readonly<
    Record<string, { readonly latestVersion: string; readonly updateAvailable: boolean }>
  > {
    const out: Record<
      string,
      { readonly latestVersion: string; readonly updateAvailable: boolean }
    > = {};
    if (!this.#lastUpdates) return out;
    for (const item of this.#lastUpdates.providers) {
      out[item.providerId] = {
        latestVersion: item.latestVersion,
        updateAvailable: item.updateAvailable,
      };
    }
    return out;
  }

  async #ensureAcpRegistry(forceRefresh = false): Promise<void> {
    const age = Date.now() - this.#acpLoadedAt;
    if (!forceRefresh && this.#acpLoadedAt > 0 && age < this.#cacheTtlMs) {
      return;
    }
    if (this.#offline) {
      const cached = await loadAcpRegistry({ cacheDir: this.#cacheDir, offline: true });
      if (cached !== KNOWN_ACP_AGENTS && cached.length > 0) {
        this.#acpEntries = cached;
        this.#acpSource = "cache";
      } else {
        this.#acpEntries = getBundledAcpRegistryEntries();
        this.#acpSource = "snapshot";
      }
      this.#acpLoadedAt = Date.now();
      return;
    }

    const loaded = await loadAcpRegistry({
      url: this.#acpRegistryUrl,
      cacheDir: this.#cacheDir,
      ...(this.#fetcher
        ? {
            fetcher: async (url, init) => {
              const res = await this.#fetcher!(url, init);
              return {
                ok: res.ok,
                ...(res.headers ? { headers: res.headers } : {}),
                ...(res.text ? { text: res.text } : {}),
                json: res.json ?? (async () => ({})),
              };
            },
          }
        : {}),
    });
    if (loaded !== KNOWN_ACP_AGENTS && loaded.length > 0) {
      this.#acpEntries = loaded;
      this.#acpSource = "live";
    } else {
      this.#acpEntries = getBundledAcpRegistryEntries();
      this.#acpSource = "snapshot";
    }
    this.#acpLoadedAt = Date.now();
  }

  async #probeVersionCached(binaryPath: string, force = false): Promise<string | undefined> {
    const existing = this.#versionProbeCache.get(binaryPath);
    if (!force && existing && Date.now() - existing.at < 5 * 60_000) {
      return existing.version;
    }
    const version = await probeCliVersion(binaryPath, ["--version"], this.#runner);
    this.#versionProbeCache.set(binaryPath, {
      ...(version !== undefined ? { version } : {}),
      at: Date.now(),
    });
    return version;
  }

  async #collectInstalledInfo(
    probeVersions: boolean,
    forceProbe = false,
  ): Promise<Record<string, ProviderInstalledInfo>> {
    const savedProviders = this.#settings.read().providers ?? {};
    const out: Record<string, ProviderInstalledInfo> = {};

    const probeTasks: Promise<void>[] = [];
    for (const [id, binary] of NATIVE_BINARY_BY_ID.entries()) {
      const binaryPath = resolveInstalledBinary(binary, this.#detectOptions);
      const installed = Boolean(binaryPath);
      const enabled = savedProviders[id]?.enabled !== false;
      out[id] = {
        installed,
        enabled,
        ...(binaryPath ? { binaryPath } : {}),
        status: installed ? "installed" : "not_installed",
      };
      if (installed && binaryPath && probeVersions) {
        probeTasks.push(
          this.#probeVersionCached(binaryPath, forceProbe).then((ver) => {
            if (ver && out[id]) {
              out[id] = { ...out[id]!, version: ver };
            }
          }),
        );
      }
    }

    const seenAcp = new Set<string>();
    const acpList = [...this.#acpEntries, ...KNOWN_ACP_AGENTS];
    for (const entry of acpList) {
      const normId = NATIVE_BINARY_BY_ID.has(entry.id) ? `acp-${entry.id}` : entry.id;
      if (seenAcp.has(normId)) continue;
      seenAcp.add(normId);

      const userCfg = savedProviders[normId] ?? savedProviders[entry.id];
      const bin = entry.command.command;
      const isGenericRunner = GENERIC_RUNNER_BINARIES.has(bin.toLowerCase());
      const canProbeBinary =
        !isGenericRunner &&
        entry.distribution?.kind !== "npx" &&
        entry.distribution?.kind !== "uvx" &&
        isAllowlistedProbeBinary(bin);

      const binaryPath = canProbeBinary
        ? resolveInstalledBinary(bin, this.#detectOptions)
        : undefined;
      const installed = Boolean(binaryPath);
      const enabled =
        typeof userCfg?.enabled === "boolean"
          ? userCfg.enabled
          : normId !== "acp-opencode" && installed;

      out[normId] = {
        installed,
        enabled,
        ...(binaryPath ? { binaryPath } : {}),
        status: installed ? "installed" : isGenericRunner ? "available" : "not_installed",
      };
      if (installed && binaryPath && probeVersions && canProbeBinary) {
        probeTasks.push(
          this.#probeVersionCached(binaryPath, forceProbe).then((ver) => {
            if (ver && out[normId]) {
              out[normId] = { ...out[normId]!, version: ver };
            }
          }),
        );
      }
    }

    if (probeTasks.length > 0) {
      await Promise.all(probeTasks);
    }
    return out;
  }

  async getCatalog(
    options: {
      readonly refresh?: boolean;
      readonly q?: string;
      readonly kind?: string;
      readonly installedOnly?: boolean;
      readonly probeVersions?: boolean;
    } = {},
  ): Promise<CatalogSnapshot> {
    await this.#ensureAcpRegistry(options.refresh === true);
    const installedById = await this.#collectInstalledInfo(
      options.probeVersions !== false,
      options.refresh === true,
    );

    const diskCache = !this.#lastUpdates ? await readUpdateCache(this.#updateCachePath) : null;
    const updatesById: Record<string, { readonly latestVersion: string }> = {};
    if (this.#lastUpdates) {
      for (const item of this.#lastUpdates.providers) {
        if (item.latestVersion && item.latestVersion !== "unknown") {
          updatesById[item.providerId] = { latestVersion: item.latestVersion };
        }
      }
    }

    const extProviders = this.#getExtensionProviders?.() ?? [];
    const customExtProviders = extProviders
      .filter((p) => p.extensionId !== "providers")
      .map((p) => ({ id: p.id, extensionId: p.extensionId }));

    let providers = buildProviderCatalog({
      acpEntries: this.#acpEntries,
      installedById,
      updatesById,
      extensionProviders: customExtProviders,
    });

    // Apply disk-cached npm/PyPI versions when live check hasn't run yet in this process.
    if (!this.#lastUpdates && diskCache) {
      providers = providers.map((entry) => {
        const pkg = entry.install.package;
        const cached = pkg ? diskCache.packages[`${entry.install.kind}:${pkg}`] : undefined;
        if (!cached) return entry;
        const latestVersion = cached.latestVersion;
        const updateAvailable =
          entry.installed &&
          Boolean(entry.installedVersion) &&
          latestVersion !== entry.installedVersion &&
          buildProviderCatalog({
            acpEntries: [],
            installedById: {
              [entry.id]: {
                installed: true,
                ...(entry.installedVersion ? { version: entry.installedVersion } : {}),
              },
            },
            updatesById: { [entry.id]: { latestVersion } },
          }).find((e) => e.id === entry.id)?.updateAvailable === true;
        return {
          ...entry,
          latestVersion,
          updateAvailable,
        };
      });
    }

    const updateCount = providers.filter((e) => e.updateAvailable).length;

    const kindFilter = options.kind?.trim().toLowerCase();
    if (kindFilter && kindFilter !== "all") {
      providers = providers.filter((e) => e.kind === kindFilter);
    }
    if (options.installedOnly) {
      providers = providers.filter((e) => e.installed);
    }
    const q = options.q?.trim().toLowerCase();
    if (q) {
      providers = providers.filter(
        (e) =>
          e.id.toLowerCase().includes(q) ||
          e.displayName.toLowerCase().includes(q) ||
          e.description.toLowerCase().includes(q) ||
          (e.binary?.toLowerCase().includes(q) ?? false) ||
          (e.install.package?.toLowerCase().includes(q) ?? false),
      );
    }

    return {
      providers,
      updatedAt: this.#lastUpdates?.checkedAt ?? diskCache?.checkedAt ?? new Date().toISOString(),
      source: this.#acpSource,
      updateCount,
      registryUrl: this.#acpRegistryUrl,
    };
  }

  /**
   * Returns cached update status immediately and triggers a background refresh
   * when stale (or when `?refresh=1` is requested past the cooldown window).
   * Never stalls daemon startup.
   */
  async getUpdates(
    options: { readonly refresh?: boolean; readonly wait?: boolean } = {},
  ): Promise<UpdatesSnapshot> {
    const now = Date.now();
    const canRefresh =
      !this.#offline &&
      !this.#checkingPromise &&
      ((options.refresh && now - this.#lastCheckStartedAt >= this.#refreshCooldownMs) ||
        (!this.#lastUpdates && !this.#lastCheckStartedAt) ||
        (this.#lastUpdates !== null &&
          now - Date.parse(this.#lastUpdates.checkedAt) >= this.#cacheTtlMs));

    if (canRefresh) {
      const task = this.#runUpdateCheck(options.refresh === true);
      if (options.wait) {
        const fresh = await task;
        return { ...fresh, checking: false };
      }
      // Fire in background; attach error handler so rejections never crash process.
      void task.catch((err) => {
        console.warn(
          `[providers] background update check failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }

    if (options.wait && this.#checkingPromise) {
      const awaited = await this.#checkingPromise;
      return { ...awaited, checking: false };
    }

    if (this.#lastUpdates) {
      return { ...this.#lastUpdates, checking: this.#checkingPromise !== null };
    }

    const diskCache = await readUpdateCache(this.#updateCachePath);
    if (diskCache) {
      return {
        checkedAt: diskCache.checkedAt,
        updateCount: 0,
        updates: [],
        providers: [],
        fromCache: true,
        checking: this.#checkingPromise !== null,
      };
    }

    return {
      checkedAt: new Date(0).toISOString(),
      updateCount: 0,
      updates: [],
      providers: [],
      fromCache: true,
      checking: this.#checkingPromise !== null,
    };
  }

  /** Non-blocking startup warm-up (schedules check without blocking `startDaemon`). */
  scheduleBackgroundUpdateCheck(): void {
    if (this.#offline || this.#checkingPromise) return;
    const timer = setTimeout(() => {
      void this.#runUpdateCheck(false).catch((err) => {
        console.warn(
          `[providers] startup update check failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, 1_500);
    timer.unref?.();
  }

  async #runUpdateCheck(force: boolean): Promise<ProviderUpdatesReport> {
    if (this.#checkingPromise) return this.#checkingPromise;
    this.#lastCheckStartedAt = Date.now();
    const run = (async () => {
      try {
        const catalog = await this.getCatalog({
          refresh: force,
          probeVersions: true,
        });
        const report = await checkProviderUpdates({
          entries: catalog.providers,
          cachePath: this.#updateCachePath,
          ttlMs: this.#cacheTtlMs,
          force,
          ...(this.#fetcher ? { fetcher: this.#fetcher } : {}),
          ...(this.#runner ? { runner: this.#runner } : {}),
        });
        this.#lastUpdates = report;
        return report;
      } finally {
        this.#checkingPromise = null;
      }
    })();
    this.#checkingPromise = run;
    return run;
  }

  async #clearCacheForPackage(entry: ProviderCatalogEntry): Promise<void> {
    if (entry.binary) {
      const binPath = resolveInstalledBinary(entry.binary, this.#detectOptions);
      if (binPath) this.#versionProbeCache.delete(binPath);
    }
    const existing = await readUpdateCache(this.#updateCachePath);
    if (existing && entry.install.package) {
      const key = `${entry.install.kind}:${entry.install.package}`;
      if (key in existing.packages) {
        const nextPackages = { ...existing.packages };
        delete nextPackages[key];
        await writeUpdateCache(this.#updateCachePath, {
          ...existing,
          packages: nextPackages,
        });
      }
    }
  }

  async #registerAcpLiveIfNeeded(entry: ProviderCatalogEntry): Promise<void> {
    if (entry.kind !== "acp" || !this.#onRegisterAdapter) return;
    if (this.#hasRegisteredProvider?.(entry.id)) return;
    const known = KNOWN_ACP_BY_ID.get(entry.id);
    const rawEntry =
      known ??
      this.#acpEntries.find(
        (a) => (NATIVE_BINARY_BY_ID.has(a.id) ? `acp-${a.id}` : a.id) === entry.id,
      );
    if (!rawEntry) return;
    try {
      let adapted: AcpRegistryEntry;
      if (known) {
        const binPath = isAllowlistedProbeBinary(known.command.command)
          ? resolveInstalledBinary(known.command.command, this.#detectOptions)
          : undefined;
        adapted = binPath
          ? {
              ...known,
              source: "builtin",
              command: { command: binPath, args: known.command.args },
            }
          : known;
      } else {
        // Never downgrade registry entries to `source: "builtin"` — keep strict safe-runner validation.
        adapted = { ...rawEntry, id: entry.id, source: "registry" };
        if (!isSafeRegistryCommand(adapted)) {
          console.warn(
            `[providers] refusing to live-register unverified ACP registry entry '${entry.id}'`,
          );
          return;
        }
      }
      this.#onRegisterAdapter(acpAdapterForEntry(adapted));
    } catch (err) {
      console.warn(
        `[providers] could not live-register '${entry.id}' after install: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async installOrUpdate(
    providerId: string,
    action: "install" | "update",
    options: { readonly dryRun?: boolean } = {},
  ): Promise<InstallOrUpdateResult> {
    const key = `${providerId}`;
    const existing = this.#inFlightMutating.get(key);
    if (existing && !options.dryRun) {
      return {
        ok: false,
        providerId,
        action,
        inProgress: true,
        agentPrompt: `Wait for the in-progress ${providerId} install/update to finish, then verify with fk setup.`,
        message: `${providerId} already has an install or update in progress.`,
      };
    }

    const work = (async (): Promise<InstallOrUpdateResult> => {
      const catalog = await this.getCatalog({ probeVersions: true });
      const entry = catalog.providers.find((e) => e.id === providerId);
      if (!entry) {
        return {
          ok: false,
          providerId,
          action,
          agentPrompt: `Find and install ${providerId} for Pitchfork, then verify it with fk setup.`,
          message: `Unknown provider '${providerId}'. Run 'fk providers browse' to see valid IDs.`,
        };
      }

      const res = await executeProviderPackageAction(entry, action, {
        ...(this.#runner ? { runner: this.#runner } : {}),
        ...(options.dryRun ? { dryRun: true } : {}),
        ...(entry.installedVersion ? { previousVersion: entry.installedVersion } : {}),
        probeAfter: async (binary) => {
          if (!isAllowlistedProbeBinary(binary)) return undefined;
          const binPath = resolveInstalledBinary(binary, this.#detectOptions);
          if (!binPath) return undefined;
          return this.#probeVersionCached(binPath, true);
        },
      });

      if (res.ok && !options.dryRun) {
        await this.#clearCacheForPackage(entry);
        if (entry.kind === "acp" && action === "install") {
          const cur = this.#settings.read();
          const prevProviders = cur.providers ?? {};
          const prevEntry = prevProviders[entry.id] ?? {};
          this.#settings.update({
            providers: {
              ...prevProviders,
              [entry.id]: { ...prevEntry, enabled: true },
            },
          });
          await this.#registerAcpLiveIfNeeded(entry);
        }
        // Trigger non-blocking refresh of cached update statuses.
        void this.#runUpdateCheck(true).catch((err) => {
          console.warn(
            `[providers] post-${action} update refresh failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }

      return res;
    })();

    if (!options.dryRun) {
      this.#inFlightMutating.set(key, work);
      try {
        return await work;
      } finally {
        this.#inFlightMutating.delete(key);
      }
    }
    return work;
  }
}

export interface BuiltinProvidersExtensionDeps {
  readonly service: ProviderCatalogService;
  readonly detectOptions?: DetectHarnessesOptions;
  readonly getProviderSettings: () => Readonly<Record<string, { readonly enabled?: boolean }>>;
  readonly hasRegisteredProvider: (id: string) => boolean;
}

/**
 * Built-in `providers` extension:
 * Bridges Pitchfork's native coding CLIs and detected/enabled ACP harnesses
 * through `ExtensionHost.registerProvider(...)`, exposing the unified provider
 * catalog view and `fk providers` CLI command.
 */
export function createBuiltinProvidersExtension(
  deps: BuiltinProvidersExtensionDeps,
): PitchforkExtension {
  return {
    id: "providers",
    name: "Providers",
    version: "0.1.0",
    description: "Built-in coding harness adapters, ACP Registry browser, and managed CLI updater.",

    setup(api: ExtensionApi) {
      deps.service.setAdapterRegistrar((adapter) => {
        if (!deps.hasRegisteredProvider(adapter.id())) {
          api.registerProvider(adapter);
        }
      });
      const adapters = buildDefaultProviderAdapters({
        providerSettings: deps.getProviderSettings(),
        acpEntries: deps.service.getStartupAcpEntries(),
        ...(deps.detectOptions ? { detectOptions: deps.detectOptions } : {}),
      });
      for (const adapter of adapters) {
        if (!deps.hasRegisteredProvider(adapter.id())) {
          api.registerProvider(adapter);
        }
      }

      api.registerView(
        {
          id: "catalog",
          title: "Providers & ACP Registry",
          description: "Installed coding CLIs, available updates, and browsable ACP Registry.",
          kind: "list_detail",
        },
        async (): Promise<ExtensionViewPayload> => {
          const snap = await deps.service.getCatalog({ probeVersions: true });
          const items: ExtensionViewItem[] = snap.providers.map((p) => ({
            id: p.id,
            label: p.displayName,
            badge: p.updateAvailable
              ? `Update ${p.installedVersion ?? "?"} → ${p.latestVersion ?? "?"}`
              : p.installed
                ? p.installedVersion
                  ? `v${p.installedVersion}`
                  : "Installed"
                : p.kind.toUpperCase(),
            description: p.description,
            detailMarkdown: [
              `## ${p.displayName}`,
              `- ID: \`${p.id}\``,
              `- Kind: \`${p.kind}\``,
              `- Installed: ${p.installed ? "yes" : "no"}${p.installedVersion ? ` (v${p.installedVersion})` : ""}`,
              ...(p.latestVersion ? [`- Latest: v${p.latestVersion}`] : []),
              `- Install command: \`${p.install.displayCommand}\``,
              ...(p.loginCommand ? [`- Sign in: \`${p.loginCommand}\``] : []),
              "",
              `> Agent prompt: ${p.agentPrompt}`,
            ].join("\n"),
          }));
          return {
            kind: "list_detail",
            title: "Providers & ACP Registry",
            summary: `${snap.providers.filter((p) => p.installed).length} installed · ${snap.updateCount} updates · ${snap.providers.length} total`,
            emptyMessage: "No providers found.",
            items,
          };
        },
      );

      api.registerCliCommand({
        name: "providers",
        description: "List, browse, install, and update coding CLI providers",
        usage:
          "fk providers [list | browse [--q query] [--acp] [--installed] | install <id> [--dry-run] | update [id|--all] [--check] [--dry-run]]",
        async run(args) {
          const sub = args[0] ?? "list";
          const hasFlag = (flag: string) => args.includes(flag);
          const getFlagVal = (flag: string): string | undefined => {
            const idx = args.indexOf(flag);
            return idx >= 0 ? args[idx + 1] : undefined;
          };

          if (sub === "list" || sub === "ls") {
            const snap = await deps.service.getCatalog({
              installedOnly: !hasFlag("--all"),
              probeVersions: true,
            });
            const lines = snap.providers.map((p) => {
              const ver = p.installedVersion ? `v${p.installedVersion}` : "-";
              const upd = p.updateAvailable ? ` -> v${p.latestVersion} (update available)` : "";
              const state = p.installed ? (p.enabled ? "ready" : "disabled") : "not installed";
              return `${p.id.padEnd(20)} ${p.kind.padEnd(9)} ${state.padEnd(13)} ${ver}${upd}`;
            });
            return {
              ok: true,
              output:
                lines.length > 0
                  ? lines.join("\n")
                  : "No providers installed. Run 'fk providers browse' to explore the ACP Registry.",
            };
          }

          if (sub === "browse" || sub === "search" || sub === "registry") {
            const q = getFlagVal("--q") ?? getFlagVal("--query");
            const kind = hasFlag("--acp") ? "acp" : hasFlag("--native") ? "native" : undefined;
            const snap = await deps.service.getCatalog({
              ...(q ? { q } : {}),
              ...(kind ? { kind } : {}),
              installedOnly: hasFlag("--installed"),
              refresh: hasFlag("--refresh"),
              probeVersions: true,
            });
            const lines = [
              `Catalog source: ${snap.source} (${snap.providers.length} providers, ${snap.updateCount} updates)`,
              ...snap.providers.map((p) => {
                const status = p.installed
                  ? "[installed]"
                  : p.install.automatable
                    ? "[installable]"
                    : "[manual]";
                const ver = p.latestVersion ? `v${p.latestVersion}` : "";
                return `${p.id.padEnd(22)} ${p.kind.padEnd(7)} ${status.padEnd(13)} ${ver.padEnd(10)} ${p.displayName}`;
              }),
            ];
            return { ok: true, output: lines.join("\n") };
          }

          if (sub === "install") {
            const targetId = args[1];
            if (!targetId || targetId.startsWith("-")) {
              return { ok: false, output: "Usage: fk providers install <id> [--dry-run]" };
            }
            const res = await deps.service.installOrUpdate(targetId, "install", {
              dryRun: hasFlag("--dry-run"),
            });
            const extra = res.manualRequired
              ? `\nCommand: ${res.command ?? ""}\nAgent prompt: ${res.agentPrompt}`
              : "";
            return { ok: res.ok, output: `${res.message}${extra}` };
          }

          if (sub === "update" || sub === "upgrade") {
            const knownUpdateFlags = new Set(["--all", "--check", "--dry-run"]);
            const positional: string[] = [];
            for (let i = 1; i < args.length; i++) {
              const token = args[i]!;
              if (token.startsWith("-")) {
                if (!knownUpdateFlags.has(token)) {
                  return {
                    ok: false,
                    output: `Unknown flag '${token}'. Usage: fk providers update <id> | --all [--check] [--dry-run]`,
                  };
                }
              } else {
                positional.push(token);
              }
            }

            if (hasFlag("--check")) {
              const snap = await deps.service.getUpdates({ refresh: true, wait: true });
              if (snap.updates.length === 0) {
                return { ok: true, output: "All installed providers are up to date." };
              }
              return {
                ok: true,
                output: [
                  `${snap.updateCount} update(s) available:`,
                  ...snap.updates.map(
                    (u) =>
                      `  ${u.providerId.padEnd(20)} v${u.installedVersion} -> v${u.latestVersion} (${u.automatable ? u.updateCommand : "manual"})`,
                  ),
                ].join("\n"),
              };
            }

            const dryRun = hasFlag("--dry-run");
            const wantAll = hasFlag("--all");
            if (positional.length > 1 || (positional.length > 0 && wantAll)) {
              return {
                ok: false,
                output: "Usage: fk providers update <id> | --all [--check] [--dry-run]",
              };
            }
            const targetId = positional[0];
            if (!targetId && !wantAll) {
              return {
                ok: false,
                output:
                  "Specify a provider id or pass --all. Usage: fk providers update <id> | --all [--check] [--dry-run]",
              };
            }

            if (targetId) {
              const res = await deps.service.installOrUpdate(targetId, "update", { dryRun });
              const extra = res.manualRequired
                ? `\nCommand: ${res.command ?? ""}\nAgent prompt: ${res.agentPrompt}`
                : "";
              return { ok: res.ok, output: `${res.message}${extra}` };
            }

            const updates = await deps.service.getUpdates({ refresh: true, wait: true });
            if (updates.updates.length === 0) {
              return { ok: true, output: "All installed providers are up to date." };
            }
            const outcomes: string[] = [];
            let allOk = true;
            for (const u of updates.updates) {
              const res = await deps.service.installOrUpdate(u.providerId, "update", { dryRun });
              if (!res.ok) allOk = false;
              outcomes.push(res.message);
            }
            return { ok: allOk, output: outcomes.join("\n") };
          }

          return {
            ok: false,
            output:
              "Unknown subcommand. Usage: fk providers [list | browse | install <id> | update [id|--all] [--check]]",
          };
        },
      });
    },
  };
}
