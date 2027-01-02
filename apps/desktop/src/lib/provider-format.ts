import type { ProviderStatus } from "./types";

const ACP_KNOWN_LABELS: Record<string, string> = {
  gemini: "Gemini CLI",
  cursor: "Cursor",
  grok: "Grok",
  copilot: "GitHub Copilot",
  goose: "Goose",
  qwen: "Qwen Code",
  kimi: "Kimi",
  mistral: "Mistral Vibe",
  omp: "Oh My Pi",
  hermes: "Hermes",
  opencode: "OpenCode",
};

function titleCaseSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Formats a provider ID (plus optional server-supplied `displayName`) into a
 * clean human label for Settings and Composer pickers.
 */
export function formatProviderLabel(id: string, displayName?: string): string {
  const trimmedDisplay = displayName?.trim();
  if (trimmedDisplay) return trimmedDisplay;
  const lower = id.trim().toLowerCase();
  if (!lower) return "Provider";
  switch (lower) {
    case "claude-code":
      return "Claude Code";
    case "claude":
      return "Claude";
    case "anthropic":
      return "Anthropic";
    case "codex":
      return "Codex";
    case "openai":
      return "OpenAI";
    case "antigravity":
      return "Antigravity";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
    case "acp":
      return "ACP";
    default: {
      if (lower.startsWith("acp-")) {
        const rest = lower.slice(4);
        const known = ACP_KNOWN_LABELS[rest];
        return `${known ?? titleCaseSlug(rest)} (ACP)`;
      }
      return titleCaseSlug(lower);
    }
  }
}

export function defaultLoginCommand(provider: ProviderStatus): string {
  if (provider.loginCommand) return provider.loginCommand;
  const msg = provider.health.message ?? "";
  const backtick = /`([^`]+)`/.exec(msg);
  if (backtick?.[1]) return backtick[1];
  switch (provider.id.toLowerCase()) {
    case "antigravity":
      return "agy auth login";
    case "claude":
    case "claude-code":
      return "claude login";
    case "codex":
      return "codex login";
    case "opencode":
      return "opencode auth login";
    case "pi":
      return "pi --help";
    default:
      return `${provider.id} login`;
  }
}

export type ProviderHealthBadgeVariant = "default" | "muted" | "attention" | "destructive";

export interface ProviderHealthBadge {
  label: "Disabled" | "Not installed" | "Needs login" | "Ready" | "Unavailable";
  variant: ProviderHealthBadgeVariant;
}

/** True when a provider health record indicates the CLI binary itself is missing. */
export function isMissingExecutableHealth(health: ProviderStatus["health"] | undefined): boolean {
  if (!health) return false;
  const status = (health.status ?? "").toLowerCase();
  if (status === "missing_executable" || status === "not_installed") return true;
  const msg = (health.message ?? "").toLowerCase();
  return (
    status !== "ok" &&
    status !== "ready" &&
    status !== "healthy" &&
    /not found on path|enoent|binary .* not found|executable .* not found/.test(msg)
  );
}

/**
 * Resolves the status badge for a provider card.
 * Checks `missing_executable` / missing-binary messages BEFORE login/auth
 * heuristics so uninstalled CLIs (like `claude-code`) are never mislabeled
 * as `"Needs login"`.
 */
export function providerHealthBadge(
  provider: ProviderStatus,
  enabled: boolean,
): ProviderHealthBadge {
  if (!enabled) return { label: "Disabled", variant: "muted" };
  if (isMissingExecutableHealth(provider.health)) {
    return { label: "Not installed", variant: "muted" };
  }
  const status = (provider.health.status ?? "").toLowerCase();
  const msg = (provider.health.message ?? "").toLowerCase();
  if (status === "ok" || status === "ready" || status === "healthy") {
    if (provider.health.authenticated === false) {
      return { label: "Needs login", variant: "attention" };
    }
    return { label: "Ready", variant: "default" };
  }
  if (
    provider.health.authenticated === false ||
    status === "needs_login" ||
    status === "needs_auth" ||
    status === "unauthenticated" ||
    status === "unconfigured" ||
    /login|auth|api key|configure/i.test(msg)
  ) {
    return { label: "Needs login", variant: "attention" };
  }
  return { label: "Unavailable", variant: "destructive" };
}

export function isProviderReady(provider: ProviderStatus): boolean {
  if (provider.enabled === false) return false;
  return providerHealthBadge(provider, true).label === "Ready";
}
