import {
  type AcpRegistryEntry,
  getBundledAcpRegistryEntries,
  KNOWN_ACP_AGENTS,
  sanitizeHttpsUrl,
} from "./acp.js";

/** Strictly validates an unversioned npm package name (no leading `-`, `.`, `_`, no flags or shell meta). */
export const SAFE_NPM_PACKAGE_NAME_RE = /^(@[a-z0-9][a-z0-9-._~]*\/)?[a-z0-9][a-z0-9-._~]*$/;

/** Strictly validates a PyPI distribution name. */
export const SAFE_PYPI_PACKAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Strictly validates a Homebrew formula name (optional tap prefix). */
export const SAFE_BREW_FORMULA_RE =
  /^([a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9._+-]{0,63}$/i;

/** Generic script/package runners that must never count as an installed agent CLI or be version-probed as one. */
export const GENERIC_RUNNER_BINARIES: ReadonlySet<string> = new Set([
  "npx",
  "uvx",
  "node",
  "npm",
  "pnpm",
  "yarn",
  "uv",
  "python",
  "python3",
  "pip",
  "pip3",
  "deno",
  "bun",
  "sh",
  "bash",
  "zsh",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
]);

const SAFE_BINARY_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Validates a bare executable basename (rejects paths, separators, `..`, flags, and shell meta). */
export function isSafeBinaryBasename(bin: string): boolean {
  if (
    typeof bin !== "string" ||
    !bin ||
    bin.includes("/") ||
    bin.includes("\\") ||
    bin.includes("..")
  ) {
    return false;
  }
  return SAFE_BINARY_BASENAME_RE.test(bin);
}

/**
 * Strictly allowlisted CLI basenames permitted for automatic `--version` probes
 * (first-party native harnesses and built-in `KNOWN_ACP_AGENTS`, excluding generic runners).
 */
export const ALLOWED_VERSION_PROBE_BINARIES: ReadonlySet<string> = new Set(
  [
    "claude",
    "codex",
    "agy",
    "opencode",
    "pi",
    ...KNOWN_ACP_AGENTS.map((a) => a.command.command),
  ].filter((b) => isSafeBinaryBasename(b) && !GENERIC_RUNNER_BINARIES.has(b.toLowerCase())),
);

/** Strictly validates a semver string (with optional leading `v`). */
export const STRICT_CLI_VERSION_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

const EXTRACT_SEMVER_RE =
  /v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?/;

export type ProviderCatalogKind = "native" | "acp" | "extension";
export type ProviderInstallMethodKind = "npm" | "uvx" | "brew" | "npx" | "manual";

export interface ProviderInstallSpec {
  readonly kind: ProviderInstallMethodKind;
  /** Validated unversioned package/formula name (for npm/uvx/brew/npx). */
  readonly package?: string;
  /** Whether Pitchfork can execute install/update safely via fixed-argv execFile. */
  readonly automatable: boolean;
  /** Human-readable command shown for manual installs or confirmation. */
  readonly displayCommand: string;
  /** Official docs or download URL (validated https: only). */
  readonly url?: string;
  /** Optional platform archive URL for binary ACP agents (validated https: only). */
  readonly archiveUrl?: string;
  /** Optional expected SHA-256 hex digest for binary ACP archives. */
  readonly sha256?: string;
}

export interface ProviderInstalledInfo {
  readonly installed: boolean;
  readonly version?: string;
  readonly binaryPath?: string;
  readonly enabled?: boolean;
  readonly healthy?: boolean;
  readonly status?: string;
  readonly message?: string;
}

export interface ProviderUpdateInfo {
  readonly providerId: string;
  readonly displayName: string;
  readonly kind: ProviderCatalogKind;
  readonly installedVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
  readonly installMethod: ProviderInstallMethodKind;
  readonly automatable: boolean;
  readonly updateCommand: string;
  readonly agentPrompt: string;
  readonly source: "npm" | "pypi" | "acp-registry" | "none";
  readonly checkedAt: string;
}

export interface ProviderCatalogEntry {
  readonly id: string;
  readonly displayName: string;
  readonly kind: ProviderCatalogKind;
  readonly description: string;
  readonly binary?: string;
  readonly featured: boolean;
  readonly source: "builtin" | "registry" | "extension";
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly installedVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly binaryPath?: string;
  readonly status?: string;
  readonly healthMessage?: string;
  readonly install: ProviderInstallSpec;
  readonly loginCommand?: string;
  readonly license?: string;
  readonly website?: string;
  readonly repository?: string;
  readonly icon?: string;
  readonly agentPrompt: string;
}

export interface NativeProviderSpec {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly binary: string;
  readonly versionArgs: readonly string[];
  readonly loginCommand: string;
  readonly installUrl: string;
  readonly repository?: string;
  readonly npmPackage?: string;
  readonly brewFormula?: string;
  readonly featured: boolean;
}

/**
 * First-party native provider specs aligned with `packages/cli/src/setup.ts`.
 * Package names are verified official registries only.
 */
export const NATIVE_PROVIDER_SPECS: readonly NativeProviderSpec[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    description: "Anthropic's native coding agent CLI with tool streaming and resume.",
    binary: "claude",
    versionArgs: ["--version"],
    loginCommand: "claude login",
    installUrl: "https://docs.anthropic.com/en/docs/claude-code",
    npmPackage: "@anthropic-ai/claude-code",
    featured: true,
  },
  {
    id: "codex",
    displayName: "Codex",
    description: "OpenAI's Codex CLI coding harness with approval modes and resume.",
    binary: "codex",
    versionArgs: ["--version"],
    loginCommand: "codex login",
    installUrl: "https://developers.openai.com/codex/cli",
    npmPackage: "@openai/codex",
    featured: true,
  },
  {
    id: "antigravity",
    displayName: "Antigravity",
    description: "Google Antigravity coding CLI with multi-model reasoning.",
    binary: "agy",
    versionArgs: ["--version"],
    loginCommand: "agy login",
    installUrl: "https://antigravity.google",
    featured: true,
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    description: "Open-source multi-provider coding CLI with flexible model routing.",
    binary: "opencode",
    versionArgs: ["--version"],
    loginCommand: "opencode providers login",
    installUrl: "https://opencode.ai",
    npmPackage: "opencode-ai",
    featured: true,
  },
  {
    id: "pi",
    displayName: "Pi",
    description: "Lightweight coding harness with direct API keys and custom local models.",
    binary: "pi",
    versionArgs: ["--version"],
    loginCommand: "pi --help",
    installUrl: "https://github.com/badlogic/pi-mono",
    repository: "https://github.com/badlogic/pi-mono",
    npmPackage: "@mariozechner/pi-coding-agent",
    featured: true,
  },
];

const FEATURED_ACP_IDS: ReadonlySet<string> = new Set([
  "gemini",
  "cursor",
  "grok-build",
  "github-copilot",
  "copilot",
  "goose",
  "qwen-code",
  "kimi",
  "kimi-code",
  "mistral-vibe",
  "acp-gemini",
  "acp-cursor",
  "acp-grok",
  "acp-copilot",
  "acp-goose",
  "acp-qwen",
]);

/** Extracts a safe, unversioned package name from an npm or PyPI distribution specifier. */
export function extractBasePackageName(
  spec: string,
  kind: "npm" | "npx" | "uvx",
): string | undefined {
  if (typeof spec !== "string") return undefined;
  const trimmed = spec.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    trimmed.startsWith(".") ||
    trimmed.startsWith("_") ||
    trimmed.includes("..") ||
    /\s/.test(trimmed)
  ) {
    return undefined;
  }
  if (kind === "uvx") {
    const eqIdx = trimmed.indexOf("==");
    const base = eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed;
    return SAFE_PYPI_PACKAGE_NAME_RE.test(base) ? base : undefined;
  }
  // npm / npx: handle scoped packages (`@scope/pkg@1.2.3`) and unscoped (`pkg@1.2.3`).
  let base = trimmed;
  if (trimmed.startsWith("@")) {
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx <= 1) return undefined;
    const atIdx = trimmed.indexOf("@", slashIdx + 1);
    if (atIdx >= 0) base = trimmed.slice(0, atIdx);
  } else {
    const atIdx = trimmed.indexOf("@");
    if (atIdx >= 0) base = trimmed.slice(0, atIdx);
  }
  return SAFE_NPM_PACKAGE_NAME_RE.test(base) ? base : undefined;
}

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly normalized: string;
}

/** Extracts the first semver version substring from CLI output or registry metadata. */
export function parseVersionString(raw: string | undefined): ParsedSemver | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const m = EXTRACT_SEMVER_RE.exec(raw.trim());
  if (!m) return undefined;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  const preRaw = m[4];
  const prerelease = preRaw ? preRaw.split(".") : [];
  const normalized = `${major}.${minor}.${patch}${preRaw ? `-${preRaw}` : ""}`;
  return { major, minor, patch, prerelease, normalized };
}

/** Compares two semver strings: returns 1 if a > b, -1 if a < b, 0 if equal/unparseable. */
export function compareVersions(a: string | undefined, b: string | undefined): -1 | 0 | 1 {
  const pa = parseVersionString(a);
  const pb = parseVersionString(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia) ? Number(ia) : Number.NaN;
    const nb = /^\d+$/.test(ib) ? Number(ib) : Number.NaN;
    const aNum = Number.isFinite(na);
    const bNum = Number.isFinite(nb);
    if (aNum && bNum) return na > nb ? 1 : -1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(installed: string | undefined, latest: string | undefined): boolean {
  if (!installed || !latest) return false;
  return compareVersions(latest, installed) > 0;
}

export interface FixedArgvCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly displayCommand: string;
}

/**
 * Converts a validated install/update spec into fixed argv suitable for `execFile`
 * (`shell: false`). Returns `undefined` if the spec is not safely automatable.
 */
export function buildSafePackageCommand(
  spec: ProviderInstallSpec,
  action: "install" | "update",
): FixedArgvCommand | undefined {
  if (!spec.automatable || !spec.package) return undefined;
  switch (spec.kind) {
    case "npm":
    case "npx": {
      if (!SAFE_NPM_PACKAGE_NAME_RE.test(spec.package)) return undefined;
      const target = `${spec.package}@latest`;
      const args = ["install", "-g", "--no-audit", "--no-fund", "--", target] as const;
      return {
        command: "npm",
        args,
        displayCommand: `npm install -g ${target}`,
      };
    }
    case "uvx": {
      if (!SAFE_PYPI_PACKAGE_NAME_RE.test(spec.package)) return undefined;
      const sub = action === "update" ? "upgrade" : "install";
      const args = ["tool", sub, "--", spec.package] as const;
      return {
        command: "uv",
        args,
        displayCommand: `uv tool ${sub} ${spec.package}`,
      };
    }
    case "brew": {
      if (!SAFE_BREW_FORMULA_RE.test(spec.package)) return undefined;
      const sub = action === "update" ? "upgrade" : "install";
      const args = [sub, "--", spec.package] as const;
      return {
        command: "brew",
        args,
        displayCommand: `brew ${sub} ${spec.package}`,
      };
    }
    default:
      return undefined;
  }
}

export function buildAgentInstallPrompt(entry: {
  readonly displayName: string;
  readonly install: ProviderInstallSpec;
  readonly loginCommand?: string;
}): string {
  const parts = [`Install ${entry.displayName} for Pitchfork and verify it with fk setup.`];
  if (entry.install.displayCommand && entry.install.automatable) {
    parts.push(`Recommended command: \`${entry.install.displayCommand}\`.`);
  } else if (entry.install.url) {
    parts.push(`Official install docs: ${entry.install.url}`);
  } else if (entry.install.archiveUrl) {
    parts.push(`Release archive: ${entry.install.archiveUrl}`);
  }
  if (entry.loginCommand) {
    parts.push(`After installing, remind me to sign in with \`${entry.loginCommand}\`.`);
  }
  return parts.join(" ");
}

function installSpecForAcpEntry(entry: AcpRegistryEntry): ProviderInstallSpec {
  const dist = entry.distribution;
  const fallbackUrl = sanitizeHttpsUrl(entry.website ?? entry.repository);
  if (dist?.kind === "npx" && dist.package) {
    const basePkg = extractBasePackageName(dist.package, "npx");
    if (basePkg) {
      return {
        kind: "npm",
        package: basePkg,
        automatable: true,
        displayCommand: `npm install -g ${basePkg}@latest`,
        ...(fallbackUrl ? { url: fallbackUrl } : {}),
      };
    }
  }
  if (dist?.kind === "uvx" && dist.package) {
    const basePkg = extractBasePackageName(dist.package, "uvx");
    if (basePkg) {
      return {
        kind: "uvx",
        package: basePkg,
        automatable: true,
        displayCommand: `uv tool install ${basePkg}`,
        ...(fallbackUrl ? { url: fallbackUrl } : {}),
      };
    }
  }
  if (dist?.kind === "binary") {
    const archiveUrl = sanitizeHttpsUrl(dist.archive);
    return {
      kind: "manual",
      automatable: false,
      displayCommand: archiveUrl
        ? `Download and install ${entry.name} from ${archiveUrl}`
        : `Install ${entry.name} from its official release page`,
      ...(fallbackUrl ? { url: fallbackUrl } : {}),
      ...(archiveUrl ? { archiveUrl } : {}),
      ...(dist.sha256 ? { sha256: dist.sha256 } : {}),
    };
  }
  return {
    kind: "manual",
    automatable: false,
    displayCommand: `Install the '${entry.command.command}' CLI on your PATH`,
    ...(fallbackUrl ? { url: fallbackUrl } : { url: "https://agentclientprotocol.com" }),
  };
}

function installSpecForNative(spec: NativeProviderSpec): ProviderInstallSpec {
  if (spec.npmPackage && SAFE_NPM_PACKAGE_NAME_RE.test(spec.npmPackage)) {
    return {
      kind: "npm",
      package: spec.npmPackage,
      automatable: true,
      displayCommand: `npm install -g ${spec.npmPackage}@latest`,
      url: spec.installUrl,
    };
  }
  if (spec.brewFormula && SAFE_BREW_FORMULA_RE.test(spec.brewFormula)) {
    return {
      kind: "brew",
      package: spec.brewFormula,
      automatable: true,
      displayCommand: `brew install ${spec.brewFormula}`,
      url: spec.installUrl,
    };
  }
  return {
    kind: "manual",
    automatable: false,
    displayCommand: `Install ${spec.displayName} from ${spec.installUrl}`,
    url: spec.installUrl,
  };
}

export interface BuildProviderCatalogInput {
  readonly acpEntries?: readonly AcpRegistryEntry[];
  readonly installedById?: Readonly<Record<string, ProviderInstalledInfo>>;
  readonly updatesById?: Readonly<Record<string, { readonly latestVersion: string }>>;
  readonly extensionProviders?: readonly {
    readonly id: string;
    readonly displayName?: string;
    readonly description?: string;
    readonly extensionId?: string;
  }[];
  readonly includeKnownAcp?: boolean;
}

const NATIVE_ID_SET = new Set(NATIVE_PROVIDER_SPECS.map((s) => s.id));

/**
 * Normalizes an ACP registry entry ID so it never collides with a native
 * Pitchfork provider ID (e.g. registry `opencode` -> `acp-opencode`).
 */
export function normalizeCatalogAcpId(rawId: string): string {
  return NATIVE_ID_SET.has(rawId) ? `acp-${rawId}` : rawId;
}

/**
 * Builds the unified, deduplicated provider catalog combining native harnesses,
 * the full ACP Registry (live/cached or bundled 46-agent offline snapshot), and
 * custom third-party extension providers.
 */
export function buildProviderCatalog(
  input: BuildProviderCatalogInput = {},
): readonly ProviderCatalogEntry[] {
  const installedById = input.installedById ?? {};
  const updatesById = input.updatesById ?? {};
  const entries: ProviderCatalogEntry[] = [];
  const seenIds = new Set<string>();

  // 1. Native first-party harnesses
  for (const spec of NATIVE_PROVIDER_SPECS) {
    const inst = installedById[spec.id];
    const installedVersion = parseVersionString(inst?.version)?.normalized ?? inst?.version;
    const latestVersion = parseVersionString(updatesById[spec.id]?.latestVersion)?.normalized;
    const install = installSpecForNative(spec);
    const installed = inst?.installed ?? false;
    const updateAvailable = installed && isNewerVersion(installedVersion, latestVersion);
    seenIds.add(spec.id);
    entries.push({
      id: spec.id,
      displayName: spec.displayName,
      kind: "native",
      description: spec.description,
      binary: spec.binary,
      featured: spec.featured,
      source: "builtin",
      installed,
      enabled: inst?.enabled ?? true,
      ...(installedVersion ? { installedVersion } : {}),
      ...(latestVersion ? { latestVersion } : {}),
      updateAvailable,
      ...(inst?.binaryPath ? { binaryPath: inst.binaryPath } : {}),
      ...(inst?.status ? { status: inst.status } : {}),
      ...(inst?.message ? { healthMessage: inst.message } : {}),
      install,
      loginCommand: spec.loginCommand,
      website: spec.installUrl,
      ...(spec.repository ? { repository: spec.repository } : {}),
      agentPrompt: buildAgentInstallPrompt({
        displayName: spec.displayName,
        install,
        loginCommand: spec.loginCommand,
      }),
    });
  }

  // 2. Full ACP Registry (live/cached when supplied, otherwise bundled 46-agent snapshot)
  const rawAcp =
    input.acpEntries && input.acpEntries.length > 0
      ? input.acpEntries
      : getBundledAcpRegistryEntries();

  for (const acp of rawAcp) {
    const id = normalizeCatalogAcpId(acp.id);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const inst = installedById[id] ?? installedById[acp.id];
    const installedVersion = parseVersionString(inst?.version)?.normalized ?? inst?.version;
    const upstreamRaw =
      updatesById[id]?.latestVersion ?? updatesById[acp.id]?.latestVersion ?? acp.version;
    const latestVersion = parseVersionString(upstreamRaw)?.normalized;
    const install = installSpecForAcpEntry(acp);
    const installed = inst?.installed ?? false;
    const updateAvailable = installed && isNewerVersion(installedVersion, latestVersion);
    const displayName = acp.id === "opencode" ? `${acp.name} (ACP)` : acp.name;
    const loginCommand = `${acp.command.command} --help`;
    entries.push({
      id,
      displayName,
      kind: "acp",
      description: acp.description ?? `${acp.name} via Agent Client Protocol.`,
      binary: acp.command.command,
      featured: Boolean(acp.featured) || FEATURED_ACP_IDS.has(acp.id) || FEATURED_ACP_IDS.has(id),
      source: acp.source,
      installed,
      enabled: inst?.enabled ?? false,
      ...(installedVersion ? { installedVersion } : {}),
      ...(latestVersion ? { latestVersion } : {}),
      updateAvailable,
      ...(inst?.binaryPath ? { binaryPath: inst.binaryPath } : {}),
      ...(inst?.status ? { status: inst.status } : {}),
      ...(inst?.message ? { healthMessage: inst.message } : {}),
      install,
      loginCommand,
      ...(acp.license ? { license: acp.license } : {}),
      ...(acp.website ? { website: acp.website } : {}),
      ...(acp.repository ? { repository: acp.repository } : {}),
      ...(acp.icon ? { icon: acp.icon } : {}),
      agentPrompt: buildAgentInstallPrompt({ displayName, install, loginCommand }),
    });
  }

  // 3. Built-in KNOWN_ACP_AGENTS entries not already present in the registry list
  if (input.includeKnownAcp !== false) {
    for (const acp of KNOWN_ACP_AGENTS) {
      if (seenIds.has(acp.id)) continue;
      seenIds.add(acp.id);
      const inst = installedById[acp.id];
      const installedVersion = parseVersionString(inst?.version)?.normalized ?? inst?.version;
      const latestVersion = parseVersionString(updatesById[acp.id]?.latestVersion)?.normalized;
      const install = installSpecForAcpEntry(acp);
      const installed = inst?.installed ?? false;
      const updateAvailable = installed && isNewerVersion(installedVersion, latestVersion);
      const loginCommand = `${acp.command.command} --help`;
      entries.push({
        id: acp.id,
        displayName: acp.name,
        kind: "acp",
        description: acp.description ?? `${acp.name} via Agent Client Protocol.`,
        binary: acp.command.command,
        featured: Boolean(acp.featured) || FEATURED_ACP_IDS.has(acp.id),
        source: "builtin",
        installed,
        enabled: inst?.enabled ?? false,
        ...(installedVersion ? { installedVersion } : {}),
        ...(latestVersion ? { latestVersion } : {}),
        updateAvailable,
        ...(inst?.binaryPath ? { binaryPath: inst.binaryPath } : {}),
        ...(inst?.status ? { status: inst.status } : {}),
        ...(inst?.message ? { healthMessage: inst.message } : {}),
        install,
        loginCommand,
        agentPrompt: buildAgentInstallPrompt({ displayName: acp.name, install, loginCommand }),
      });
    }
  }

  // 4. Third-party extension-registered providers
  for (const ext of input.extensionProviders ?? []) {
    if (seenIds.has(ext.id)) continue;
    seenIds.add(ext.id);
    const inst = installedById[ext.id];
    const installedVersion = parseVersionString(inst?.version)?.normalized ?? inst?.version;
    const displayName = ext.displayName?.trim() || ext.id;
    const install: ProviderInstallSpec = {
      kind: "manual",
      automatable: false,
      displayCommand: ext.extensionId
        ? `Provided by extension '${ext.extensionId}'`
        : "Provided by an installed Pitchfork extension",
    };
    entries.push({
      id: ext.id,
      displayName,
      kind: "extension",
      description:
        ext.description?.trim() ||
        (ext.extensionId
          ? `Registered by extension '${ext.extensionId}'.`
          : "Custom provider registered by an extension."),
      featured: false,
      source: "extension",
      installed: inst?.installed ?? true,
      enabled: inst?.enabled ?? true,
      ...(installedVersion ? { installedVersion } : {}),
      updateAvailable: false,
      ...(inst?.status ? { status: inst.status } : {}),
      ...(inst?.message ? { healthMessage: inst.message } : {}),
      install,
      agentPrompt: buildAgentInstallPrompt({ displayName, install }),
    });
  }

  // Sort: native first, then featured, then installed, then alphabetical by display name.
  entries.sort((a, b) => {
    const kindRank = (k: ProviderCatalogKind) => (k === "native" ? 0 : k === "extension" ? 1 : 2);
    const kr = kindRank(a.kind) - kindRank(b.kind);
    if (kr !== 0) return kr;
    if (a.featured !== b.featured) return a.featured ? -1 : 1;
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  return entries;
}
