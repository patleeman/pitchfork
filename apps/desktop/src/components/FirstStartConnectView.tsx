import { Check, Copy, RefreshCw, Server, Terminal } from "lucide-react";
import { memo, useRef, useState } from "react";
import {
  data,
  enterDemoMode,
  getPrefs,
  notify,
  retryConnection,
  saveServerProfile,
  switchServer,
} from "../lib/app";
import { formatServerDisplayName, validateServerUrl } from "../lib/servers";
import { useStore } from "../lib/store";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

const AGENT_SETUP_PROMPT =
  "Read https://pitchfork.work/llms.txt and set up Pitchfork on this machine for me.";
const INSTALL_COMMAND = "curl -fsSL https://pitchfork.work/install.sh | sh";
const START_COMMAND = "fk daemon start";

function CopyLine({
  label,
  value,
  mono = true,
  copiedKey,
  onCopy,
  copyKey,
}: {
  label?: string;
  value: string;
  mono?: boolean;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  copyKey: string;
}) {
  const copied = copiedKey === copyKey;
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-border-seam bg-surface-recessed px-3.5 py-2.5">
      <div className="min-w-0 flex-1">
        {label ? (
          <div className="mb-1 text-[11px] font-medium text-subtle-foreground">{label}</div>
        ) : null}
        <p
          className={cn(
            "m-0 select-all break-words text-[12.5px] leading-relaxed text-foreground",
            mono && "font-mono text-[12px]",
          )}
        >
          {value}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={() => onCopy(copyKey, value)}
        aria-label={copied ? `Copied ${label ?? "command"}` : `Copy ${label ?? "command"}`}
        className="h-8 shrink-0 px-2.5 sm:h-7"
      >
        {copied ? (
          <>
            <Check className="size-3" strokeWidth={1.8} aria-hidden="true" />
            <span>Copied</span>
          </>
        ) : (
          <>
            <Copy className="size-3" strokeWidth={1.8} aria-hidden="true" />
            <span>Copy</span>
          </>
        )}
      </Button>
    </div>
  );
}

/**
 * Calm first-start connect screen shown when Pitchfork Desktop launches
 * normally (without `?demo=1` or `?embed=1&tour=1`) and cannot reach `fkd`.
 */
export const FirstStartConnectView = memo(function FirstStartConnectView() {
  const baseUrl = useStore(data, (s) => s.baseUrl);
  const connError = useStore(data, (s) => s.connError);
  useStore(data, (s) => s.secretsRev);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [enteringDemo, setEnteringDemo] = useState(false);
  const [showRemoteForm, setShowRemoteForm] = useState(false);
  const [remoteUrl, setRemoteUrl] = useState("");
  const [remoteName, setRemoteName] = useState("");
  const [remoteToken, setRemoteToken] = useState("");
  const [remoteError, setRemoteError] = useState("");
  const [connectingRemote, setConnectingRemote] = useState(false);
  const actionGenRef = useRef(0);

  const busy = retrying || enteringDemo || connectingRemote;

  const prefs = getPrefs();
  const savedServers = prefs.savedServers;

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1800);
    } catch {
      notify("Clipboard unavailable — select and copy manually.", "error");
    }
  };

  const handleRetry = async () => {
    if (busy) return;
    const gen = ++actionGenRef.current;
    setRetrying(true);
    try {
      await retryConnection();
    } finally {
      if (actionGenRef.current === gen) setRetrying(false);
    }
  };

  const handleExploreDemo = async () => {
    if (busy) return;
    const gen = ++actionGenRef.current;
    setEnteringDemo(true);
    try {
      await enterDemoMode();
    } finally {
      if (actionGenRef.current === gen) setEnteringDemo(false);
    }
  };

  const handleRemoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const validated = validateServerUrl(remoteUrl);
    if (!validated) {
      setRemoteError("Enter a valid http:// or https:// server URL.");
      return;
    }
    const gen = ++actionGenRef.current;
    setRemoteError("");
    setConnectingRemote(true);
    try {
      await saveServerProfile({
        name: remoteName.trim(),
        url: validated,
        token: remoteToken.trim(),
        updateToken: true,
        switchAfterSave: true,
      });
    } catch (err) {
      if (actionGenRef.current === gen) {
        setRemoteError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (actionGenRef.current === gen) setConnectingRemote(false);
    }
  };

  const handleSwitchSaved = async (id: string) => {
    if (busy) return;
    const gen = ++actionGenRef.current;
    setConnectingRemote(true);
    setRemoteError("");
    try {
      await switchServer(id);
    } catch (err) {
      if (actionGenRef.current === gen) {
        setRemoteError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (actionGenRef.current === gen) setConnectingRemote(false);
    }
  };

  const targetDisplay = baseUrl || prefs.serverUrl || "http://127.0.0.1:4790";

  return (
    <main
      data-first-start-connect=""
      className="flex h-full min-h-0 w-full flex-1 flex-col overflow-y-auto bg-background text-foreground"
    >
      <div className="h-9 shrink-0 select-none" data-tauri-drag-region />

      <div className="mx-auto flex w-full max-w-[540px] flex-1 flex-col justify-center px-5 pb-12 pt-4 sm:px-6">
        <div className="flex flex-col gap-6">
          {/* Calm header */}
          <div className="flex flex-col gap-2">
            <h1 className="m-0 text-[24px] font-semibold leading-tight tracking-[-0.025em] text-heading-ink sm:text-[26px]">
              Pitchfork isn’t running yet
            </h1>
            <p className="m-0 max-w-[52ch] text-[14px] leading-relaxed text-muted-foreground">
              Desktop could not reach the local daemon at{" "}
              <code className="inline-block max-w-full overflow-x-auto whitespace-nowrap rounded bg-surface-recessed px-1.5 py-0.5 align-bottom font-mono text-[12px] text-foreground">
                {targetDisplay}
              </code>
              . Start it on this machine or connect to another one.
            </p>
            {connError ? (
              <p className="m-0 text-[12px] text-subtle-foreground" data-conn-error-detail="">
                {connError}
              </p>
            ) : null}
          </div>

          {/* Actions */}
          <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
            <Button
              type="button"
              onClick={() => void handleRetry()}
              disabled={busy}
              className="h-11 w-full px-4 sm:h-9 sm:w-auto"
              data-retry-connection=""
            >
              <RefreshCw
                className={cn("size-3.5", retrying && "animate-spin")}
                strokeWidth={1.8}
                aria-hidden="true"
              />
              <span>{retrying ? "Checking…" : "Retry connection"}</span>
            </Button>

            <Button
              type="button"
              variant="outline"
              onClick={() => setShowRemoteForm((open) => !open)}
              className="h-11 w-full px-4 sm:h-9 sm:w-auto"
              aria-expanded={showRemoteForm}
              data-connect-remote-toggle=""
            >
              <Server className="size-3.5" strokeWidth={1.7} aria-hidden="true" />
              <span>Connect to another machine</span>
            </Button>
          </div>

          {/* Inline remote machine switcher / form */}
          {showRemoteForm ? (
            <section
              data-remote-connect-panel=""
              className="flex flex-col gap-3 rounded-lg border border-border-seam bg-surface-raised p-4"
            >
              {savedServers.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="text-[11px] font-medium text-subtle-foreground">
                    Saved machines
                  </div>
                  <div className="flex flex-col divide-y divide-border-seam/70 rounded-md border border-border-seam bg-background">
                    {savedServers.map((profile) => (
                      <div
                        key={profile.id}
                        className="flex items-center justify-between gap-2 px-3 py-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[12.5px] font-medium text-foreground">
                            {formatServerDisplayName(profile)}
                          </div>
                          <div className="truncate font-mono text-[11px] text-subtle-foreground">
                            {profile.url}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleSwitchSaved(profile.id)}
                          className="h-8 shrink-0 sm:h-7"
                        >
                          Connect
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              <form onSubmit={(e) => void handleRemoteSubmit(e)} className="flex flex-col gap-2.5">
                <div className="text-[11px] font-medium text-subtle-foreground">Add a machine</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <label className="flex flex-col gap-1 text-[12px]">
                    <span className="text-muted-foreground">Server URL</span>
                    <input
                      type="url"
                      required
                      value={remoteUrl}
                      onChange={(e) => setRemoteUrl(e.target.value)}
                      placeholder="https://my-host.ts.net:4790"
                      className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 font-mono text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[12px]">
                    <span className="text-muted-foreground">Label (optional)</span>
                    <input
                      type="text"
                      value={remoteName}
                      onChange={(e) => setRemoteName(e.target.value)}
                      placeholder="Home server"
                      className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                    />
                  </label>
                </div>
                <label className="flex flex-col gap-1 text-[12px]">
                  <span className="text-muted-foreground">Bearer token (optional)</span>
                  <input
                    type="password"
                    value={remoteToken}
                    onChange={(e) => setRemoteToken(e.target.value)}
                    placeholder="Paste token from fk pair"
                    className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-2.5 font-mono text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                  />
                </label>
                {remoteError ? (
                  <p className="m-0 text-[12px] text-destructive-text" role="alert">
                    {remoteError}
                  </p>
                ) : null}
                <div className="flex justify-end gap-2 pt-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowRemoteForm(false)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={busy}>
                    {connectingRemote ? "Connecting…" : "Save & connect"}
                  </Button>
                </div>
              </form>
            </section>
          ) : null}

          {/* Setup paths */}
          <div className="flex flex-col gap-4 border-t border-border-seam pt-6">
            <div className="flex flex-col gap-2">
              <div className="text-[12.5px] font-medium text-heading-ink">
                Give this to your agent
              </div>
              <CopyLine
                value={AGENT_SETUP_PROMPT}
                mono={false}
                copyKey="agent-prompt"
                copiedKey={copiedKey}
                onCopy={(k, t) => void handleCopy(k, t)}
              />
            </div>

            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-1.5 text-[12.5px] font-medium text-heading-ink">
                <Terminal className="size-3.5 text-subtle-foreground" strokeWidth={1.7} />
                <span>Or run in your terminal</span>
              </div>
              <div className="flex flex-col gap-2">
                <CopyLine
                  label="Install CLI and daemon"
                  value={INSTALL_COMMAND}
                  copyKey="install"
                  copiedKey={copiedKey}
                  onCopy={(k, t) => void handleCopy(k, t)}
                />
                <CopyLine
                  label="Start the daemon"
                  value={START_COMMAND}
                  copyKey="start"
                  copiedKey={copiedKey}
                  onCopy={(k, t) => void handleCopy(k, t)}
                />
              </div>
            </div>
          </div>

          {/* Quiet demo opt-in */}
          <div className="flex flex-col items-start gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
            <span className="text-[12px] text-subtle-foreground">
              Waiting for the daemon automatically…
            </span>
            <button
              type="button"
              onClick={() => void handleExploreDemo()}
              disabled={busy}
              data-explore-demo-btn=""
              className="cursor-pointer rounded py-1 text-[12px] font-medium text-foreground underline decoration-border-seam underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50 sm:px-1"
            >
              {enteringDemo ? "Loading demo…" : "Explore demo instead"}
            </button>
          </div>
        </div>
      </div>
    </main>
  );
});
