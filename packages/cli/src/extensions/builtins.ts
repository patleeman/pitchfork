import type { ModelInfo } from "@pitchfork/core";
import type { ExtensionHost } from "@pitchfork/runtime";
import { createAccountPoolExtension } from "./account-pool.js";
import { createAutomationsExtension } from "./automations.js";
import { createBackupExtension } from "./backup.js";
import { createCommsExtension } from "./comms.js";
import { createConcurrencyLimitExtension } from "./concurrency-limit.js";
import { createDesignsExtension } from "./designs.js";
import { createGitToolsExtension } from "./git-tools.js";
import { createHostsExtension, type RemoteHostTracker } from "./hosts.js";
import { createKeepAwakeExtension } from "./keep-awake.js";
import { createLedgerSummariesExtension } from "./ledger-summaries.js";
import { createMcpBridgeExtension } from "./mcp-bridge.js";
import { createMonologueExtension } from "./monologue.js";
import { createOnboardingExtension } from "./onboarding.js";
import { createPactExtension } from "./pact.js";
import { createPagesExtension } from "./pages.js";
import { createProviderRetryExtension } from "./provider-retry.js";
import {
  type BuiltinProvidersExtensionDeps,
  createBuiltinProvidersExtension,
} from "./providers.js";
import { createPushNotificationsExtension } from "./push-notifications.js";
import { createReconcilerExtension } from "./reconciler.js";
import { createRoutingExtension } from "./routing.js";
import { createScheduledSendExtension } from "./scheduled-send.js";
import { createSecretsExtension } from "./secrets.js";
import { createSettingsExtension } from "./settings-ext.js";
import { createSkillsExtension } from "./skills.js";
import { createTailscaleExtension } from "./tailscale.js";
import { createTasksExtension } from "./tasks.js";
import { createTopicsExtension } from "./topics.js";
import { createTriageExtension } from "./triage.js";
import { createUsageExtension } from "./usage.js";
import { createWikiCullExtension } from "./wiki-cull.js";
import { createWorkbenchExtension } from "./workbench.js";
import { createWorkspacesExtension } from "./workspaces.js";

export interface BuiltinExtensionsDeps {
  readonly listProviderModels: (
    id: string,
    opts?: { readonly cwd?: string; readonly refresh?: boolean },
  ) => Promise<readonly ModelInfo[]>;
  readonly hosts: RemoteHostTracker;
  readonly providers?: BuiltinProvidersExtensionDeps;
}

export async function registerBuiltinExtensions(
  extensions: ExtensionHost,
  deps: BuiltinExtensionsDeps,
): Promise<void> {
  if (deps.providers) {
    await extensions.register(createBuiltinProvidersExtension(deps.providers));
  }
  // Register account-pool before provider-retry so account failover runs before backoff retry.
  await extensions.register(createAccountPoolExtension());
  await extensions.register(createAutomationsExtension());
  await extensions.register(createBackupExtension());
  await extensions.register(createCommsExtension());
  await extensions.register(createConcurrencyLimitExtension());
  await extensions.register(createGitToolsExtension());
  await extensions.register(createKeepAwakeExtension());
  await extensions.register(createMonologueExtension());
  await extensions.register(createLedgerSummariesExtension());
  await extensions.register(createMcpBridgeExtension());
  await extensions.register(createOnboardingExtension());
  await extensions.register(createPagesExtension());
  await extensions.register(createDesignsExtension());
  await extensions.register(createWorkbenchExtension());
  await extensions.register(createPactExtension());
  await extensions.register(createProviderRetryExtension());
  await extensions.register(createPushNotificationsExtension());
  await extensions.register(createReconcilerExtension());
  await extensions.register(createRoutingExtension());
  await extensions.register(createScheduledSendExtension());
  await extensions.register(createSecretsExtension());
  await extensions.register(createSettingsExtension({ listModels: deps.listProviderModels }));
  await extensions.register(createSkillsExtension());
  await extensions.register(createTailscaleExtension());
  await extensions.register(createTasksExtension());
  await extensions.register(createTopicsExtension());
  await extensions.register(createTriageExtension());
  await extensions.register(createUsageExtension());
  await extensions.register(createWikiCullExtension());
  await extensions.register(createWorkspacesExtension());
  await extensions.register(createHostsExtension(deps.hosts));
}
