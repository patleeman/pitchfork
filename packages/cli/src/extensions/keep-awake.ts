import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

/**
 * Built-in `keep-awake` extension:
 * Prevents host sleep while Pitchfork turns are actively running using `systemd-inhibit`
 * on Linux or `caffeinate` on macOS.
 */
export function createKeepAwakeExtension(): PitchforkExtension {
  return {
    id: "keep-awake",
    name: "Keep Awake",
    version: "0.1.0",
    description: "Keep the host awake while active Pitchfork turns are running.",

    setup(api: ExtensionApi) {
      api.settings.define(
        [
          {
            key: "enabled",
            label: "Enable keep-awake",
            description: "Prevent host idle/sleep while Pitchfork turns are actively running.",
            type: "boolean",
            default: false,
          },
        ],
        "Host sleep-inhibition setting stored in settings.json.",
      );

      let inhibitor: ChildProcess | null = null;
      let lastError: string | undefined;

      const isEnabled = (): boolean => Boolean(api.settings.get<{ enabled?: boolean }>().enabled);

      const setEnabled = (enabled: boolean): void => {
        api.settings.update({ enabled });
        syncInhibitor();
        api.emitUpdate("main");
      };

      api.settings.onChange(() => {
        syncInhibitor();
        api.emitUpdate("main");
      });

      const releaseInhibitor = (): void => {
        if (!inhibitor) return;
        const proc = inhibitor;
        inhibitor = null;
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
      };

      const acquireInhibitor = (): void => {
        if (inhibitor) return;
        lastError = undefined;
        try {
          if (process.platform === "darwin") {
            inhibitor = spawn("caffeinate", ["-i"], { stdio: "ignore" });
          } else if (process.platform === "linux") {
            inhibitor = spawn(
              "systemd-inhibit",
              [
                "--what=idle:sleep",
                "--who=pitchfork",
                "--why=Active Pitchfork turns",
                "sleep",
                "infinity",
              ],
              { stdio: "ignore" },
            );
          } else {
            return;
          }
          inhibitor.unref?.();
          inhibitor.on("error", (err) => {
            lastError = err.message;
            inhibitor = null;
          });
          inhibitor.on("exit", () => {
            inhibitor = null;
          });
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          inhibitor = null;
        }
      };

      const syncInhibitor = (): void => {
        if (!isEnabled()) {
          releaseInhibitor();
          return;
        }
        const activeCount = api.runtime.listActiveTurns().length;
        if (activeCount > 0) {
          acquireInhibitor();
        } else {
          releaseInhibitor();
        }
      };

      api.onEvent((event) => {
        if (event.type === "turn_started" || event.type === "turn_finished") {
          syncInhibitor();
        }
      });

      api.registerService({
        start() {
          syncInhibitor();
        },
        stop() {
          releaseInhibitor();
        },
      });

      api.registerView(
        {
          id: "main",
          title: "Keep Awake",
          description: "Prevent host sleep while turns are active",
          kind: "kv",
        },
        (): ExtensionViewPayload => ({
          kind: "kv",
          title: "Keep Awake",
          summary: isEnabled() ? (inhibitor ? "inhibiting sleep" : "armed (idle)") : "disabled",
          entries: [
            { key: "Enabled", value: isEnabled() ? "yes" : "no" },
            {
              key: "Holding sleep lock",
              value: inhibitor ? `yes (pid ${inhibitor.pid ?? "?"})` : "no",
            },
            { key: "Active turns", value: String(api.runtime.listActiveTurns().length) },
            {
              key: "Platform backend",
              value: process.platform === "darwin" ? "caffeinate" : "systemd-inhibit",
            },
            ...(lastError ? [{ key: "Last error", value: lastError }] : []),
          ],
          globalActions: [
            {
              id: "toggle",
              label: isEnabled() ? "Disable" : "Enable",
              key: "t",
              style: "primary",
              payload: { enabled: !isEnabled() },
            },
          ],
        }),
      );

      api.registerAction("toggle", (payload) => {
        const next = payload["enabled"] === true;
        setEnabled(next);
        return { ok: true, message: `Keep-awake ${next ? "enabled" : "disabled"}.`, refresh: true };
      });

      api.registerCommand(
        {
          name: "keep-awake",
          description: "Toggle or check host keep-awake inhibition during active turns",
          usage: "fk keep-awake [status | enable | disable]",
        },
        (args) => {
          const sub = args[0] ?? "status";
          if (sub === "enable") {
            setEnabled(true);
            return { ok: true, output: "Keep-awake enabled." };
          }
          if (sub === "disable") {
            setEnabled(false);
            return { ok: true, output: "Keep-awake disabled." };
          }
          return {
            ok: true,
            output: `enabled=${isEnabled()} holding_lock=${inhibitor !== null} active_turns=${api.runtime.listActiveTurns().length}`,
          };
        },
      );
    },
  };
}
