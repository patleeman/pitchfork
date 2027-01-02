import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  PanelRight,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { FkdError } from "../lib/api";
import {
  api,
  attempt,
  data,
  notify,
  openExtensionPanel,
  openExtensionView,
  refreshExtensions,
} from "../lib/app";
import { useStore } from "../lib/store";
import type { ExtensionManifest } from "../lib/types";
import { ActionButton, Row, Stack, StatusDot, Surface, Text } from "../ui";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  "tools:mcp": "Register MCP agent tools",
  "hooks:runtime": "Run lifecycle hooks during turns",
  "attention:write": "Create attention notices and decisions",
  "sqlite:local": "Store local extension SQLite data",
  "settings:own": "Read and write extension settings",
  "routes:private": "Mount authenticated daemon HTTP routes",
  "routes:public": "Mount unauthenticated public HTTP routes",
  "services:background": "Run background services and timers",
  "providers:register": "Register agent runtime providers",
  "decision:register": "Register decision model providers",
  "ai:register": "Register helper AI services",
  "ui:web-panel": "Render sandboxed Web Panels inside Workbench",
  "ui:slots": "Contribute semantic client UI slots",
  "themes:register": "Contribute OKLCH theme packs",
  "network:outbound": "Make outbound network requests",
  "secrets:request": "Request secrets stored in vault",
};

function describeCapability(cap: string): string {
  return CAPABILITY_LABELS[cap] ?? cap;
}

export interface ExtensionStatusMeta {
  label: string;
  dotTone: "success" | "muted" | "warning" | "danger";
  badgeVariant: "default" | "muted" | "attention" | "destructive" | "success";
  needsApproval: boolean;
  isEscalation: boolean;
}

/**
 * Returns true strictly when an HTTP 409 response indicates that user approval
 * or capability escalation review is required (rather than a generic load error).
 */
export function isApprovalRequiredError(err: unknown): boolean {
  if (!(err instanceof FkdError) || err.status !== 409) return false;
  const body = err.body;
  if (body.reason === "unapproved" || body.reason === "escalation") return true;
  if (body.approved === false) return true;
  if (body.requiresApproval === true) return true;
  if (body.code === "APPROVAL_REQUIRED" || body.code === "CAPABILITY_ESCALATION") return true;
  if (Array.isArray(body.escalatedCapabilities) && body.escalatedCapabilities.length > 0) {
    return true;
  }
  return false;
}

/** Derives CVD-safe dot + explicit text status metadata for an extension row. */
export function extensionStatusMeta(ext: ExtensionManifest): ExtensionStatusMeta {
  const escalated = ext.escalatedCapabilities ?? [];
  if (ext.status === "escalation" || escalated.length > 0) {
    return {
      label: "Capability escalation",
      dotTone: "warning",
      badgeVariant: "attention",
      needsApproval: true,
      isEscalation: true,
    };
  }
  if (ext.status === "error" || ext.loadError) {
    return {
      label: "Error",
      dotTone: "danger",
      badgeVariant: "destructive",
      needsApproval: false,
      isEscalation: false,
    };
  }
  if (ext.source === "user" && ext.approved === false) {
    return {
      label: "Needs approval",
      dotTone: "warning",
      badgeVariant: "attention",
      needsApproval: true,
      isEscalation: false,
    };
  }
  if (ext.enabled === false) {
    return {
      label: "Disabled",
      dotTone: "muted",
      badgeVariant: "muted",
      needsApproval: false,
      isEscalation: false,
    };
  }
  if (ext.loaded === false) {
    return {
      label: "Not loaded",
      dotTone: "muted",
      badgeVariant: "muted",
      needsApproval: false,
      isEscalation: false,
    };
  }
  return {
    label: "Active",
    dotTone: "success",
    badgeVariant: "success",
    needsApproval: false,
    isEscalation: false,
  };
}

export function ExtensionsSettingsSection() {
  const extensions = useStore(data, (s) => s.extensions);
  const registryError = useStore(data, (s) => s.extensionsRegistryError);

  const [reloading, setReloading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [builtinsOpen, setBuiltinsOpen] = useState(false);
  const [inlineError, setInlineError] = useState<Record<string, string>>({});

  const { userExtensions, builtinExtensions } = useMemo(() => {
    const user: ExtensionManifest[] = [];
    const builtin: ExtensionManifest[] = [];
    for (const ext of extensions) {
      if (ext.source === "user") user.push(ext);
      else builtin.push(ext);
    }
    return { userExtensions: user, builtinExtensions: builtin };
  }, [extensions]);

  const handleReload = async () => {
    setReloading(true);
    try {
      const res = await attempt("Reload extensions failed", () => api().reloadExtensions());
      await refreshExtensions();
      if (res) {
        const errCount = res.errors?.length ?? 0;
        notify(
          errCount > 0
            ? `Reloaded extensions with ${errCount} ${errCount === 1 ? "error" : "errors"}`
            : "Reloaded extensions",
          errCount > 0 ? "error" : "info",
        );
      }
    } finally {
      setReloading(false);
    }
  };

  const handleEnable = async (ext: ExtensionManifest) => {
    setBusyId(ext.id);
    setInlineError((prev) => {
      const next = { ...prev };
      delete next[ext.id];
      return next;
    });
    try {
      const res = await api().enableExtension(ext.id);
      await refreshExtensions();
      if (res.loaded) {
        notify(`Enabled ${ext.name}`);
      } else {
        notify(`Enabled ${ext.name} (${res.reason || "pending reload"})`);
      }
    } catch (err) {
      await refreshExtensions();
      if (isApprovalRequiredError(err)) {
        // Explicit capability review required before activating unapproved/escalated extensions.
        setReviewingId(ext.id);
        const fkdErr = err as FkdError;
        const msg =
          fkdErr.body.reason === "unapproved"
            ? "Review and approve capabilities before enabling this extension."
            : fkdErr.message;
        setInlineError((prev) => ({ ...prev, [ext.id]: msg }));
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError((prev) => ({ ...prev, [ext.id]: msg }));
      notify(`Enable ${ext.name} failed: ${msg}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleDisable = async (ext: ExtensionManifest) => {
    setBusyId(ext.id);
    setInlineError((prev) => {
      const next = { ...prev };
      delete next[ext.id];
      return next;
    });
    try {
      await api().disableExtension(ext.id);
      await refreshExtensions();
      if (reviewingId === ext.id) setReviewingId(null);
      notify(`Disabled ${ext.name}`);
    } catch (err) {
      notify(
        `Disable ${ext.name} failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleApprove = async (ext: ExtensionManifest) => {
    setBusyId(ext.id);
    setInlineError((prev) => {
      const next = { ...prev };
      delete next[ext.id];
      return next;
    });
    try {
      const capabilities = ext.capabilities ?? [];
      const res = await api().approveExtension(ext.id, capabilities);
      await refreshExtensions();
      setReviewingId(null);
      if (res.loaded) {
        notify(`Approved and enabled ${ext.name}`);
      } else if (res.enabled === false) {
        notify(`Approved ${ext.name} (still disabled)`);
      } else {
        notify(`Approved ${ext.name}`);
      }
    } catch (err) {
      await refreshExtensions();
      const msg = err instanceof Error ? err.message : String(err);
      setInlineError((prev) => ({ ...prev, [ext.id]: msg }));
      notify(`Approve ${ext.name} failed: ${msg}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const renderUserRow = (ext: ExtensionManifest, idx: number) => {
    const meta = extensionStatusMeta(ext);
    const isBusy = busyId === ext.id;
    const isReviewing = reviewingId === ext.id;
    const escalatedSet = new Set(ext.escalatedCapabilities ?? []);
    const allCaps = ext.capabilities ?? [];
    const views = ext.views ?? [];
    const panels = ext.panels ?? [];
    const errText = inlineError[ext.id] ?? ext.loadError;

    return (
      <div
        key={ext.id}
        data-ext-row={ext.id}
        className={cn("px-3 py-3", idx > 0 && "border-t border-border-hairline")}
      >
        {/* Row 1: Identity + Status (left) and lifecycle button (right) */}
        <div className="flex items-center justify-between gap-2">
          <Row gap="xs" align="center" className="min-w-0 flex-1">
            <StatusDot tone={meta.dotTone} className="shrink-0" />
            <span className="truncate text-xs font-medium text-foreground">{ext.name}</span>
            <Badge variant="muted" className="shrink-0">
              v{ext.version}
            </Badge>
            <Badge variant={meta.badgeVariant} className="shrink-0">
              {meta.label}
            </Badge>
          </Row>

          <Row gap="xs" className="shrink-0">
            {meta.needsApproval && (
              <Button
                variant={isReviewing ? "outline" : "default"}
                size="xs"
                data-ext-review-btn={ext.id}
                disabled={isBusy}
                onClick={() => setReviewingId((prev) => (prev === ext.id ? null : ext.id))}
              >
                {!isReviewing && <ShieldCheck className="size-3" />}
                <span>{isReviewing ? "Hide Review" : "Review & Approve"}</span>
              </Button>
            )}
            {ext.enabled === false ? (
              <Button
                variant="secondary"
                size="xs"
                data-ext-enable-btn={ext.id}
                disabled={isBusy}
                onClick={() => void handleEnable(ext)}
              >
                <span>{isBusy ? "Enabling…" : "Enable"}</span>
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="xs"
                data-ext-disable-btn={ext.id}
                disabled={isBusy}
                onClick={() => void handleDisable(ext)}
              >
                <span>{isBusy ? "Disabling…" : "Disable"}</span>
              </Button>
            )}
          </Row>
        </div>

        {/* Row 2: Full-width description */}
        <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted-foreground">
          {ext.description}
        </p>

        {/* Row 3: Compact metadata counts + View/Panel launchers */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] text-subtle-foreground tabular-nums">
            <span>
              {views.length} {views.length === 1 ? "view" : "views"}
            </span>
            {panels.length > 0 && (
              <span>
                {panels.length} {panels.length === 1 ? "panel" : "panels"}
              </span>
            )}
            <span>
              {ext.commands.length} {ext.commands.length === 1 ? "command" : "commands"}
            </span>
            <span>
              {ext.tools.length} {ext.tools.length === 1 ? "tool" : "tools"}
            </span>
            {allCaps.length > 0 && (
              <span>
                {allCaps.length} {allCaps.length === 1 ? "capability" : "capabilities"}
              </span>
            )}
            {(ext.themes?.length ?? 0) > 0 && (
              <span>
                {ext.themes!.length} {ext.themes!.length === 1 ? "theme" : "themes"}
              </span>
            )}
            {(ext.aiServices?.length ?? 0) > 0 && <span>{ext.aiServices!.length} AI</span>}
            {ext.hookHealth?.tripped && (
              <Badge
                variant="attention"
                className="whitespace-nowrap"
                data-ext-circuit-tripped={ext.id}
              >
                Hook breaker tripped ({ext.hookHealth.failures})
              </Badge>
            )}
            {!ext.hookHealth?.tripped && (ext.hookHealth?.failures ?? 0) > 0 && (
              <span className="text-[var(--sem-warning)]">
                {ext.hookHealth!.failures} hook{" "}
                {ext.hookHealth!.failures === 1 ? "error" : "errors"}
              </span>
            )}
          </div>

          {ext.loaded !== false && (views.length > 0 || panels.length > 0) && (
            <Row gap="xs" wrap className="shrink-0">
              {views.map((view) => (
                <Button
                  key={view.id}
                  variant="outline"
                  size="xs"
                  data-ext-open-view={`${ext.id}/${view.id}`}
                  onClick={() => openExtensionView(ext.id, view.id, view.title)}
                >
                  <ExternalLink className="size-3" />
                  <span>{view.title}</span>
                </Button>
              ))}
              {panels.map((panel) => (
                <Button
                  key={panel.id}
                  variant="outline"
                  size="xs"
                  data-ext-open-panel={`${ext.id}/${panel.id}`}
                  onClick={() => openExtensionPanel(ext.id, panel.id, panel.title)}
                >
                  <PanelRight className="size-3" />
                  <span>{panel.title}</span>
                </Button>
              ))}
            </Row>
          )}
        </div>

        {errText && !isReviewing && (
          <Row gap="xs" align="center" className="mt-2 text-[11px] text-[var(--sem-danger)]">
            <AlertTriangle className="size-3 shrink-0" />
            <span>{errText}</span>
          </Row>
        )}

        {/* Explicit capability review panel before approving */}
        {isReviewing && (
          <Surface
            level="recessed"
            bordered="all"
            radius="md"
            padding="sm"
            data-ext-approval-panel={ext.id}
            className="mt-2.5 flex flex-col gap-2"
          >
            <Row justify="between" align="center">
              <Row gap="xs" align="center">
                <ShieldCheck className="size-3.5 text-[var(--sem-warning)]" strokeWidth={1.75} />
                <Text variant="secondary" tone="heading" className="text-xs font-medium">
                  {meta.isEscalation
                    ? "New capabilities requested"
                    : "Review requested capabilities"}
                </Text>
              </Row>
              <button
                type="button"
                aria-label="Cancel capability review"
                onClick={() => setReviewingId(null)}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[4px] text-subtle-foreground hover:bg-state-hover hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </Row>

            {errText && (
              <Text variant="micro" className="text-[var(--sem-warning)]">
                {errText}
              </Text>
            )}

            {allCaps.length > 0 ? (
              <ul className="divide-y divide-border-hairline border-y border-border-hairline">
                {allCaps.map((cap) => {
                  const isNew = escalatedSet.has(cap);
                  return (
                    <li
                      key={cap}
                      className="flex flex-wrap items-center justify-between gap-2 py-2 text-[11.5px]"
                    >
                      <Stack gap="none" className="min-w-0 flex-1">
                        <span className="font-mono text-[11px] text-foreground">{cap}</span>
                        <span className="text-[10.5px] text-subtle-foreground">
                          {describeCapability(cap)}
                        </span>
                      </Stack>
                      {isNew && <Badge variant="attention">New</Badge>}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <Text variant="micro" tone="muted">
                This extension requests no elevated capabilities.
              </Text>
            )}

            <Row gap="xs" align="center" className="pt-0.5">
              <Button
                variant="default"
                size="xs"
                data-ext-confirm-approve={ext.id}
                disabled={isBusy}
                onClick={() => void handleApprove(ext)}
              >
                <ShieldCheck className="size-3" />
                <span>{isBusy ? "Approving…" : "Approve & Enable"}</span>
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={isBusy}
                onClick={() => setReviewingId(null)}
              >
                Cancel
              </Button>
            </Row>
          </Surface>
        )}
      </div>
    );
  };

  return (
    <Surface
      id="settings-extensions"
      level="raised"
      bordered="all"
      radius="lg"
      padding="md"
      className="scroll-mt-4"
    >
      <div className="mb-3 flex items-center gap-2">
        <Puzzle className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
        <h3 className="text-sm font-medium text-foreground">Extensions</h3>
        <span className="ml-auto text-[11px] text-subtle-foreground tabular-nums">
          {userExtensions.length} user · {builtinExtensions.length} built-in
        </span>
        <ActionButton
          variant="secondary"
          size="xs"
          data-ext-reload-btn=""
          disabled={reloading}
          onClick={() => void handleReload()}
        >
          <RefreshCw className={cn("size-3", reloading && "animate-spin")} />
          <span>{reloading ? "Reloading…" : "Reload"}</span>
        </ActionButton>
      </div>

      {registryError && (
        <Row gap="xs" align="center" className="mb-2.5 text-xs text-[var(--sem-danger)]">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>Registry warning: {registryError}</span>
        </Row>
      )}

      {/* User Extensions */}
      {userExtensions.length > 0 ? (
        <div
          className="overflow-hidden rounded-md border border-border-seam bg-background"
          data-user-extensions-list=""
        >
          {userExtensions.map((ext, idx) => renderUserRow(ext, idx))}
        </div>
      ) : (
        <Text variant="muted" tone="subtle" className="block py-2">
          No user extensions installed yet. Place extensions in your Pitchfork extensions folder or
          run <code className="font-mono text-[11px]">fk ext install</code>.
        </Text>
      )}

      {/* Built-in Extensions (quiet collapsible list) */}
      {builtinExtensions.length > 0 && (
        <div className="mt-3 border-t border-border-hairline pt-2.5">
          <button
            type="button"
            aria-expanded={builtinsOpen}
            onClick={() => setBuiltinsOpen((v) => !v)}
            className="flex w-full cursor-pointer items-center gap-1.5 rounded-[5px] py-1 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            {builtinsOpen ? (
              <ChevronDown className="size-3.5 shrink-0" />
            ) : (
              <ChevronRight className="size-3.5 shrink-0" />
            )}
            <span>Built-in extensions ({builtinExtensions.length})</span>
          </button>

          {builtinsOpen && (
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {builtinExtensions.map((ext) => (
                <div
                  key={ext.id}
                  className="rounded-md border border-border-hairline bg-background p-2.5"
                >
                  <Row justify="between" align="center" gap="xs">
                    <span className="truncate text-xs font-medium text-foreground">{ext.name}</span>
                    <Badge variant="muted">v{ext.version}</Badge>
                  </Row>
                  <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                    {ext.description}
                  </p>
                  <div className="mt-1.5 text-[10.5px] text-subtle-foreground tabular-nums">
                    {ext.commands.length} commands · {ext.tools.length} tools · {ext.views.length}{" "}
                    views
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Surface>
  );
}
