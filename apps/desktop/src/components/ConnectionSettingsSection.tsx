import {
  Check,
  Lock,
  Pencil,
  Plug,
  Plus,
  QrCode,
  RefreshCw,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { forwardRef, useEffect, useState } from "react";
import {
  attempt,
  data,
  deleteServerProfile,
  getPrefs,
  notify,
  saveServerProfile,
  switchServer,
  testConnection,
} from "../lib/app";
import { isEmbedRequest } from "../lib/embed";
import { LOOPBACK_URL } from "../lib/prefs";
import {
  formatServerDisplayName,
  loadServerToken,
  type SavedServerProfile,
  validateServerUrl,
} from "../lib/servers";
import { useStore } from "../lib/store";
import { isTauri } from "../lib/transport";
import { ActionButton, Row, Stack, StatusDot, Surface, Text } from "../ui";
import { PairMobileCard } from "./PairMobileCard";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

/**
 * Pure helper guaranteeing editing a server URL never carries an old URL's bearer
 * token to a different host (including across A -> B -> C URL edits).
 */
export function resolveTokenAfterUrlChange(state: {
  token: string;
  tokenBoundUrl: string;
  nextRawUrl: string;
}): { token: string; tokenBoundUrl: string; cleared: boolean } {
  const nextNorm = validateServerUrl(state.nextRawUrl);
  const changed =
    Boolean(state.tokenBoundUrl) &&
    (nextNorm === null
      ? state.nextRawUrl.trim() !== state.tokenBoundUrl
      : nextNorm !== state.tokenBoundUrl);
  if (changed && state.token.length > 0) {
    return { token: "", tokenBoundUrl: nextNorm ?? "", cleared: true };
  }
  return {
    token: state.token,
    tokenBoundUrl: state.token.length > 0 ? (nextNorm ?? state.tokenBoundUrl) : (nextNorm ?? ""),
    cleared: false,
  };
}

interface ServerFormState {
  mode: "add" | "edit";
  id?: string;
  originalUrl: string;
  tokenBoundUrl: string;
  name: string;
  url: string;
  token: string;
  hasExistingToken: boolean;
  tokenClearedByUrlChange: boolean;
}

const EMPTY_ADD_FORM: ServerFormState = {
  mode: "add",
  originalUrl: "",
  tokenBoundUrl: "",
  name: "",
  url: "",
  token: "",
  hasExistingToken: false,
  tokenClearedByUrlChange: false,
};

export function serverActionAriaLabel(
  action: "Edit" | "Remove",
  profile: Pick<SavedServerProfile, "id" | "name" | "url">,
  profiles: readonly Pick<SavedServerProfile, "id" | "name" | "url">[],
): string {
  const displayName = formatServerDisplayName(profile);
  const lowerDisplay = displayName.toLowerCase();
  const hasCollision = profiles.some(
    (other) =>
      other.id !== profile.id && formatServerDisplayName(other).toLowerCase() === lowerDisplay,
  );
  return hasCollision ? `${action} ${displayName} (${profile.url})` : `${action} ${displayName}`;
}

export interface ConnectionSettingsSectionProps {
  connDotTone: "info" | "success" | "warning" | "danger";
  connHostLabel: string;
  connStatusLabel: string;
  connLatencyMs: number | null;
  connLatestSeq: number;
  connBaseUrl: string;
}

export const ConnectionSettingsSection = forwardRef<HTMLDivElement, ConnectionSettingsSectionProps>(
  function ConnectionSettingsSection(
    { connDotTone, connHostLabel, connStatusLabel, connLatencyMs, connLatestSeq, connBaseUrl },
    ref,
  ) {
    const secretsRev = useStore(data, (s) => s.secretsRev);
    const connMode = useStore(data, (s) => s.mode);
    const embedMode = isEmbedRequest();
    const nativeKeychain = isTauri();

    const [profiles, setProfiles] = useState<SavedServerProfile[]>(() => getPrefs().savedServers);
    const [activeId, setActiveId] = useState<string>(() => getPrefs().activeServerId);
    const [form, setForm] = useState<ServerFormState | null>(null);
    const [formError, setFormError] = useState("");
    const [testingId, setTestingId] = useState<string | null>(null);
    const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>(
      {},
    );
    const [formTesting, setFormTesting] = useState(false);
    const [formTestResult, setFormTestResult] = useState<{ ok: boolean; text: string } | null>(
      null,
    );
    const [saving, setSaving] = useState(false);
    const [switchingId, setSwitchingId] = useState<string | null>(null);
    const [pairOpen, setPairOpen] = useState(false);

    useEffect(() => {
      void secretsRev;
      const p = getPrefs();
      setProfiles(p.savedServers);
      setActiveId(p.activeServerId);
    }, [secretsRev]);

    const openAddForm = () => {
      setFormError("");
      setFormTestResult(null);
      setForm({ ...EMPTY_ADD_FORM });
    };

    const openEditForm = async (profile: SavedServerProfile) => {
      setFormError("");
      setFormTestResult(null);
      // Load strictly this server's own isolated token — NEVER carry another server's token.
      const ownToken = await loadServerToken(profile.id, profile.url, {
        tauriRuntime: nativeKeychain,
      });
      const normalized = validateServerUrl(profile.url) ?? profile.url;
      setForm({
        mode: "edit",
        id: profile.id,
        originalUrl: normalized,
        tokenBoundUrl: ownToken.length > 0 ? normalized : "",
        name: profile.name,
        url: profile.url,
        token: ownToken,
        hasExistingToken: ownToken.length > 0,
        tokenClearedByUrlChange: false,
      });
    };

    const closeForm = () => {
      setForm(null);
      setFormError("");
      setFormTestResult(null);
    };

    const handleTestProfile = async (profile: SavedServerProfile) => {
      if (embedMode) return;
      setTestingId(profile.id);
      try {
        // Test strictly with this server's own isolated token.
        const ownToken = await loadServerToken(profile.id, profile.url, {
          tauriRuntime: nativeKeychain,
        });
        const res = await testConnection(profile.url, ownToken);
        setTestResults((prev) => ({
          ...prev,
          [profile.id]: {
            ok: true,
            text: `${res.latencyMs}ms · #${res.latestSeq}`,
          },
        }));
      } catch (err) {
        setTestResults((prev) => ({
          ...prev,
          [profile.id]: {
            ok: false,
            text: err instanceof Error ? err.message : String(err),
          },
        }));
      } finally {
        setTestingId(null);
      }
    };

    const handleTestForm = async () => {
      if (!form || embedMode) return;
      const validated = validateServerUrl(form.url);
      if (!validated) {
        setFormError("Server URL must start with http:// or https:// and include a host.");
        return;
      }
      setFormError("");
      setFormTesting(true);
      setFormTestResult(null);
      try {
        // Never send a token bound to a different host URL.
        const candidateToken =
          form.tokenBoundUrl && validated !== form.tokenBoundUrl ? "" : form.token.trim();
        const res = await testConnection(validated, candidateToken);
        setFormTestResult({
          ok: true,
          text: `Connected · ${res.latencyMs}ms · ledger #${res.latestSeq}`,
        });
      } catch (err) {
        setFormTestResult({
          ok: false,
          text: `Failed · ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        setFormTesting(false);
      }
    };

    const handleSaveForm = async (switchNow: boolean) => {
      if (!form || embedMode) return;
      const validated = validateServerUrl(form.url);
      if (!validated) {
        setFormError("Server URL must start with http:// or https:// and include a host.");
        return;
      }
      setFormError("");
      setSaving(true);
      try {
        const tokenToSave =
          form.tokenBoundUrl && validated !== form.tokenBoundUrl ? "" : form.token.trim();
        const saved = await attempt("Save server failed", () =>
          saveServerProfile(
            {
              ...(form.mode === "edit" && form.id ? { id: form.id } : {}),
              name: form.name,
              url: validated,
              token: tokenToSave,
              updateToken: true,
              switchAfterSave: switchNow,
            },
            { tauriRuntime: nativeKeychain },
          ),
        );
        if (saved) {
          const p = getPrefs();
          setProfiles(p.savedServers);
          setActiveId(p.activeServerId);
          closeForm();
          notify(
            switchNow
              ? `Switched to ${formatServerDisplayName(saved)}`
              : `Saved ${formatServerDisplayName(saved)}`,
          );
        }
      } finally {
        setSaving(false);
      }
    };

    const handleSwitch = async (profile: SavedServerProfile) => {
      if (embedMode) return;
      if (profile.id === activeId && connMode === "live") return;
      setSwitchingId(profile.id);
      try {
        const ok = await attempt("Switch server failed", () =>
          switchServer(profile.id, { tauriRuntime: nativeKeychain }),
        );
        if (ok) {
          const p = getPrefs();
          setProfiles(p.savedServers);
          setActiveId(p.activeServerId);
          notify(`Switched to ${formatServerDisplayName(profile)}`);
        }
      } finally {
        setSwitchingId(null);
      }
    };

    const handleRemove = async (profile: SavedServerProfile) => {
      if (embedMode) return;
      const ok = await attempt("Remove server failed", () =>
        deleteServerProfile(profile.id, { tauriRuntime: nativeKeychain }),
      );
      if (ok) {
        const p = getPrefs();
        setProfiles(p.savedServers);
        setActiveId(p.activeServerId);
        if (form?.id === profile.id) closeForm();
        setTestResults((prev) => {
          const next = { ...prev };
          delete next[profile.id];
          return next;
        });
        notify(`Removed ${formatServerDisplayName(profile)}`);
      }
    };

    return (
      <Surface
        ref={ref}
        id="settings-connection"
        level="raised"
        bordered="all"
        radius="lg"
        padding="md"
        className="scroll-mt-4"
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">Connection</h3>
          <ActionButton
            variant="secondary"
            size="xs"
            data-add-server-btn=""
            disabled={embedMode}
            onClick={() => (form?.mode === "add" ? closeForm() : openAddForm())}
          >
            {form?.mode === "add" ? (
              <>
                <X className="size-3" />
                <span>Cancel</span>
              </>
            ) : (
              <>
                <Plus className="size-3" />
                <span>Add Server</span>
              </>
            )}
          </ActionButton>
        </div>

        <div className="flex flex-col gap-3">
          {/* Live connection status summary */}
          <Surface
            level="recessed"
            bordered="all"
            radius="md"
            padding="sm"
            className="@container"
            data-connection-status-strip=""
          >
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 @[380px]:grid-cols-4">
              <Stack gap="none" className="min-w-0">
                <Text variant="micro" tone="subtle">
                  Host
                </Text>
                <Row gap="xs" align="center" className="mt-0.5 min-w-0">
                  <StatusDot tone={connDotTone} />
                  <Text variant="secondary" tone="heading" truncate className="text-xs font-medium">
                    {connHostLabel}
                  </Text>
                </Row>
              </Stack>

              <Stack gap="none" className="min-w-0">
                <Text variant="micro" tone="subtle">
                  Status
                </Text>
                <Text variant="secondary" tone="heading" className="mt-0.5 text-xs font-medium">
                  {connStatusLabel}
                </Text>
              </Stack>

              <Stack gap="none" className="min-w-0">
                <Text variant="micro" tone="subtle">
                  Latency
                </Text>
                <Text
                  variant="secondary"
                  tone="heading"
                  tabular
                  className="mt-0.5 text-xs font-medium"
                >
                  {connLatencyMs !== null ? `${connLatencyMs}ms` : "—"}
                </Text>
              </Stack>

              <Stack gap="none" className="min-w-0">
                <Text variant="micro" tone="subtle">
                  Ledger seq
                </Text>
                <Text
                  variant="secondary"
                  tone="heading"
                  tabular
                  className="mt-0.5 text-xs font-medium"
                >
                  #{connLatestSeq}
                </Text>
              </Stack>
            </div>
            <Text
              variant="micro"
              tone="muted"
              truncate
              className="mt-2 block border-t border-border-hairline pt-2 font-mono"
            >
              {connBaseUrl || "demo"}
            </Text>
          </Surface>

          {/* Saved Servers List */}
          <div className="flex flex-col gap-1.5" data-saved-servers-list="">
            <div className="flex items-center justify-between">
              <Text
                variant="micro"
                tone="subtle"
                className="font-medium uppercase tracking-[0.05em]"
              >
                Saved Servers
              </Text>
              <Text variant="micro" tone="subtle" tabular>
                {profiles.length} {profiles.length === 1 ? "profile" : "profiles"}
              </Text>
            </div>

            <div className="overflow-hidden rounded-md border border-border-seam bg-background">
              {profiles.map((profile, idx) => {
                const isActive = profile.id === activeId;
                const displayName = formatServerDisplayName(profile);
                const result = testResults[profile.id];
                const isTesting = testingId === profile.id;
                const isSwitching = switchingId === profile.id;
                return (
                  <div
                    key={profile.id}
                    data-saved-server-row={profile.id}
                    className={cn(
                      "flex flex-wrap items-center gap-2 px-3 py-2.5",
                      idx > 0 && "border-t border-border-hairline",
                      isActive && "bg-surface-recessed/50",
                    )}
                  >
                    <StatusDot tone={isActive ? connDotTone : "muted"} className="shrink-0" />
                    <Stack gap="none" className="min-w-[140px] flex-1">
                      <Row gap="xs" align="center" className="min-w-0">
                        <span className="truncate text-xs font-medium text-foreground">
                          {displayName}
                        </span>
                        {isActive && <Badge variant="success">Active</Badge>}
                      </Row>
                      <span className="truncate font-mono text-[11px] text-subtle-foreground">
                        {profile.url}
                      </span>
                      {result && (
                        <span
                          className={cn(
                            "mt-0.5 text-[10.5px] tabular-nums",
                            result.ok ? "text-muted-foreground" : "text-[var(--sem-danger)]",
                          )}
                        >
                          {result.ok ? `Healthy · ${result.text}` : `Failed · ${result.text}`}
                        </span>
                      )}
                    </Stack>

                    <Row gap="xs" className="shrink-0">
                      {!isActive && (
                        <Button
                          variant="default"
                          size="xs"
                          disabled={embedMode || isSwitching}
                          data-server-row-switch={profile.id}
                          onClick={() => void handleSwitch(profile)}
                        >
                          <Plug className="size-3" />
                          <span>{isSwitching ? "Switching…" : "Switch"}</span>
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={embedMode || isTesting}
                        data-server-row-test={profile.id}
                        onClick={() => void handleTestProfile(profile)}
                      >
                        <RefreshCw className={cn("size-3", isTesting && "animate-spin")} />
                        <span>Test</span>
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={embedMode}
                        aria-label={serverActionAriaLabel("Edit", profile, profiles)}
                        data-server-row-edit={profile.id}
                        onClick={() => void openEditForm(profile)}
                      >
                        <Pencil className="size-3" />
                      </Button>
                      {profiles.length > 1 && (
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={embedMode}
                          aria-label={serverActionAriaLabel("Remove", profile, profiles)}
                          data-server-row-remove={profile.id}
                          onClick={() => void handleRemove(profile)}
                        >
                          <Trash2 className="size-3" />
                        </Button>
                      )}
                    </Row>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Inline Add / Edit Server Form */}
          {form && (
            <Surface
              level="recessed"
              bordered="all"
              radius="md"
              padding="sm"
              data-server-form=""
              className="flex flex-col gap-2.5"
            >
              <Row justify="between" align="center">
                <Text variant="secondary" tone="heading" className="text-xs font-medium">
                  {form.mode === "edit" ? `Edit ${form.name || "server"}` : "Add remote server"}
                </Text>
                <button
                  type="button"
                  aria-label="Close server form"
                  onClick={closeForm}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[5px] text-subtle-foreground hover:bg-state-hover hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              </Row>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Display Name</span>
                  <input
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                    placeholder="Studio daemon"
                    value={form.name}
                    onChange={(e) => setForm((f) => (f ? { ...f, name: e.target.value } : f))}
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Daemon Base URL</span>
                  <input
                    className="h-8 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                    placeholder={LOOPBACK_URL}
                    value={form.url}
                    onChange={(e) => {
                      const nextRaw = e.target.value;
                      setFormError("");
                      setFormTestResult(null);
                      setForm((f) => {
                        if (!f) return f;
                        const resolved = resolveTokenAfterUrlChange({
                          token: f.token,
                          tokenBoundUrl: f.tokenBoundUrl,
                          nextRawUrl: nextRaw,
                        });
                        return {
                          ...f,
                          url: nextRaw,
                          token: resolved.token,
                          tokenBoundUrl: resolved.tokenBoundUrl,
                          ...(resolved.cleared
                            ? { hasExistingToken: false, tokenClearedByUrlChange: true }
                            : {}),
                        };
                      });
                    }}
                  />
                </label>
              </div>

              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">
                  Bearer Token (optional, isolated per server)
                </span>
                <input
                  className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                  type="password"
                  autoComplete="off"
                  placeholder={
                    form.hasExistingToken
                      ? "Stored token loaded — edit or clear to update"
                      : "Optional fkd API token"
                  }
                  value={form.token}
                  onChange={(e) =>
                    setForm((f) => {
                      if (!f) return f;
                      const val = e.target.value;
                      const norm = validateServerUrl(f.url);
                      return {
                        ...f,
                        token: val,
                        tokenBoundUrl: val.length > 0 ? (norm ?? f.url.trim()) : "",
                        tokenClearedByUrlChange: false,
                      };
                    })
                  }
                />
                {form.tokenClearedByUrlChange && (
                  <span className="mt-0.5 text-[11px] text-[var(--sem-warning)]">
                    URL changed — previous bearer token was cleared. Enter a token for this server
                    if required.
                  </span>
                )}
                <span className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-subtle-foreground">
                  <Lock className="size-3" strokeWidth={1.7} />
                  <span>
                    {nativeKeychain
                      ? "Stored in macOS Keychain under this server URL only"
                      : "Stored separately per server profile — never shared across hosts"}
                  </span>
                </span>
              </label>

              {formError && (
                <Text variant="micro" className="text-[var(--sem-danger)]">
                  {formError}
                </Text>
              )}

              <Row gap="xs" wrap align="center">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={formTesting || embedMode}
                  onClick={() => void handleTestForm()}
                >
                  <RefreshCw className={cn("size-3", formTesting && "animate-spin")} />
                  <span>{formTesting ? "Testing…" : "Test"}</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={saving || embedMode}
                  onClick={() => void handleSaveForm(false)}
                >
                  <Check className="size-3" />
                  <span>Save</span>
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  disabled={saving || embedMode}
                  onClick={() => void handleSaveForm(true)}
                >
                  <Plug className="size-3" />
                  <span>Save &amp; Switch</span>
                </Button>
                {formTestResult && (
                  <span
                    className={cn(
                      "text-xs",
                      formTestResult.ok ? "text-muted-foreground" : "text-[var(--sem-danger)]",
                    )}
                  >
                    {formTestResult.text}
                  </span>
                )}
              </Row>
            </Surface>
          )}

          {embedMode && (
            <Text variant="micro" tone="subtle">
              Live server switching is disabled in embedded demo mode.
            </Text>
          )}

          {/* Inline expandable Pair mobile QR flow */}
          <div id="settings-mobile-pairing" className="mt-1 border-t border-border-seam pt-3">
            <Row justify="between" align="center" gap="sm" wrap>
              <Stack gap="none" className="min-w-0 flex-1">
                <Row gap="xs" align="center">
                  <Smartphone className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
                  <Text variant="secondary" tone="heading" className="text-xs font-semibold">
                    Mobile pairing
                  </Text>
                </Row>
                <Text variant="micro" tone="subtle" className="mt-0.5">
                  Scan a QR code with Pitchfork Mobile or iPhone Camera.
                </Text>
              </Stack>
              <ActionButton
                variant="secondary"
                size="xs"
                data-pair-mobile-toggle=""
                aria-expanded={pairOpen}
                onClick={() => setPairOpen((v) => !v)}
                className="shrink-0"
              >
                <QrCode className="size-3" />
                <span>{pairOpen ? "Hide QR" : "Pair mobile"}</span>
              </ActionButton>
            </Row>

            {pairOpen && (
              <div className="mt-3" data-pair-mobile-panel="">
                <PairMobileCard />
              </div>
            )}
          </div>
        </div>
      </Surface>
    );
  },
);
