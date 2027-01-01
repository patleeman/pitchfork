import { useEffect, useRef, useState } from "react";
import { data, isOwnerStreaming, turnsStore, ui } from "../lib/app";
import { useStore } from "../lib/store";
import { normalizeAppearance } from "../theme/appearance";
import { defaultEngineDeps, ThemeEngine } from "../theme/engine";
import { watchEnvironment } from "../theme/guards";
import { canonicalThemeId, getThemePackage } from "../theme/registry";
import { derivePitchforkSignals } from "../theme/signals";

/**
 * Mounted ONLY while a live WebGL scene theme is active so classic solid themes
 * pay zero store-subscription or derivation overhead on streaming turns/heartbeats.
 */
function SceneSignalsBridge({ engine }: { engine: ThemeEngine }) {
  const threads = useStore(data, (s) => s.threads);
  const approvalsCount = useStore(data, (s) => s.approvals.length);
  const waitingCount = useStore(data, (s) => s.statusBoard?.needsYou.length ?? 0);
  const mainStreaming = useStore(turnsStore, (s) => isOwnerStreaming(s.turns, "main"));
  const prevRunningRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const signals = derivePitchforkSignals({
      scopeId: "pitchfork-main",
      threads,
      pendingApprovalCount: approvalsCount,
      waitingOnUserCount: waitingCount,
      mainStreaming,
      previousRunningIds: prevRunningRef.current,
    });
    prevRunningRef.current = new Set(
      signals.workers.filter((w) => w.status === "running").map((w) => w.threadId),
    );
    engine.setSignals(signals);
  }, [engine, threads, approvalsCount, waitingCount, mainStreaming]);

  return null;
}

/**
 * Full-window WebGL scene backdrop rendered behind Pitchfork Desktop's shell.
 * When a classic solid theme is selected, the engine clears all glass attributes
 * and detaches signal subscriptions for zero runtime overhead.
 */
export function SceneBackdrop() {
  const hostRef = useRef<HTMLDivElement>(null);
  const [engine, setEngine] = useState<ThemeEngine | null>(null);

  const themeId = useStore(ui, (s) => s.theme);
  const preview = useStore(ui, (s) => s.themePreview);
  const appearancePrefs = useStore(ui, (s) => s.appearance);

  const activeId = canonicalThemeId(preview?.themeId ?? themeId);
  const activePkg = getThemePackage(activeId);
  const isSceneActive = activePkg?.scene.kind === "shader";

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const doc = el.ownerDocument;
    const view = doc.defaultView ?? window;
    const created = new ThemeEngine({
      ...defaultEngineDeps(doc),
      host: el,
    });
    setEngine(created);
    const stopEnv = watchEnvironment(
      { document: doc, window: view, navigator: view.navigator },
      (env) => created.setEnvironment(env),
    );
    return () => {
      stopEnv();
      created.dispose();
      setEngine(null);
    };
  }, []);

  useEffect(() => {
    if (!engine) return;
    if (!activePkg || activePkg.scene.kind !== "shader") {
      engine.show(null, "dark");
      return;
    }
    const effectivePrefs = preview?.appearance ?? appearancePrefs;
    const appearance = normalizeAppearance(activePkg.id, effectivePrefs);
    const requestedMode = appearance.mode ?? (activePkg.variants.dark ? "dark" : "light");
    engine.show(
      {
        key: `${activePkg.id}:${appearance.mode ?? "auto"}:${appearance.intensity}:${appearance.glass}:${appearance.motion}`,
        theme: activePkg,
        appearance,
      },
      requestedMode,
    );
  }, [engine, activePkg, preview, appearancePrefs]);

  return (
    <div ref={hostRef} data-pf-scene-root="" aria-hidden="true">
      {isSceneActive && engine ? <SceneSignalsBridge engine={engine} /> : null}
    </div>
  );
}
