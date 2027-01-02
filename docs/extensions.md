# Extensions

Extensions run inside `fkd` with its OS permissions. Install only trusted code. The daemon loads 32 built-in registrations first (31 unconditional plus the conditional providers extension), then approved local extensions from `<dataDir>/extensions/`. This page covers building, installing, and securing extensions. The full built-in catalog lives in [Built-in Extensions](builtin-extensions.md), and MCP tool details live in [MCP and Tools](mcp-and-tools.md).

## Quick start

```sh
fk ext new my-ext --template tool
cd my-ext && node --test
fk ext install .
fk ext approve my-ext
fk ext enable my-ext
fk ext reload
fk ext doctor
```

`fk ext new` supports four zero-dependency ESM templates:

- `tool` (default for `fk ext new`): registers an MCP tool under `tools:mcp`.
- `view` (default for `fk ext init`): registers a Tier-A `kv` view and CLI command under `ui:slots`.
- `provider`: registers a deterministic decision model provider under `decision:register`.
- `full`: combines tool, view, command, decision provider, and typed settings.

Every scaffold includes `pitchfork.json`, `index.mjs`, `package.json`, `README.md`, and a runnable `test/extension.test.mjs` suite (`node --test`). Use `--force` only when you intentionally want to overwrite a non-empty target directory.

## Starter authoring skill

Pitchfork seeds `/skills/pitchfork-extension-authoring.md` directly into your editable Tree Wiki alongside its other scenario skills (see [Skills](skills.md)). Agents can invoke `/pitchfork-extension-authoring` to review manifest rules, minimal capabilities, `@pitchfork/sdk` APIs, `@pitchfork/sdk/testing`, and the safe install/approve/reload workflow. Edit or delete `/skills/pitchfork-extension-authoring.md` anytime—there is no hidden built-in fallback.

## Safe install and content-hash approval

`fk ext install <local-dir>` stages files into a private temporary directory, rejects symlinks and non-regular files, and prints a sanitized **Permission & Capability Review Card** showing:

- `ID`, `Version`, and `Entry` path
- `SHA-256` content-digest prefix computed on the staged copy
- `Capabilities` (with a note flagging sensitive capabilities)
- non-empty declared manifest sections (`Commands`, `Views`, `Panels`, `Hooks`, `Providers`, `Decision`, `Tabs`, `Slots`, `Themes`) and capability notes for `Tools` and `Routes`

Control characters, ANSI escapes, and Unicode bidi overrides are stripped or escaped before printing.

On an interactive TTY, `fk ext install` asks `Approve and enable this extension now? [y/N]` with a fail-closed default of `N`, and binds approval strictly to the staged content digest that was reviewed. If the staged files change before commit, installation aborts without approving. On non-TTY shells (including agent runs and scripts), it stays unapproved and prints the exact `fk ext approve <id>` and `fk ext reload` steps. Never pass `--approve` automatically without explicit user approval.

Approval binds to both the manifest version and a SHA-256 digest of the extension directory (excluding `.git` and `node_modules`). Editing any file inside an installed extension directory invalidates approval and blocks loading until you review the change and run `fk ext approve <id>` again.

## Lifecycle commands

`fk extensions` is an alias for `fk ext`.

| Command                                                                              | Purpose                                              |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `fk ext list`                                                                        | List built-in and installed extensions with status   |
| `fk ext new <name> [--dir <path>] [--template tool\|view\|provider\|full] [--force]` | Scaffold a new extension directory with tests        |
| `fk ext init <id> [--dir <path>] [--template ...] [--force]`                         | Alias for scaffolding (defaults to `view` template)  |
| `fk ext install <local-dir> [--approve]`                                             | Copy a local extension into `<dataDir>/extensions/`  |
| `fk ext approve <id>`                                                                | Approve an extension's current manifest and digest   |
| `fk ext enable <id>` / `disable <id>`                                                | Toggle an installed extension                        |
| `fk ext uninstall <id>`                                                              | Remove an installed extension from disk              |
| `fk ext reload`                                                                      | Reload external extensions inside the running daemon |
| `fk ext doctor`                                                                      | Check manifests, containment, and approval status    |
| `fk ext view <ext> <view>`                                                           | Render a declarative Tier-A view from the CLI        |
| `fk ext action <ext> <action> [json]`                                                | Run a registered extension action                    |
| `fk ext run <ext> <cmd> [args...]`                                                   | Invoke a registered extension CLI command            |

`new`, `init`, `install`, `uninstall`, and `doctor` operate on local files and cannot target a remote `--server`.

## Manifest and capabilities

Every external extension ships a `pitchfork.json` manifest listing its `id`, `name`, `version`, `description`, `entry`, `capabilities`, and optional `contributes` block (`commands`, `views`, `panels`, `workbenchTabs`, `slots`, `settings`, `hooks`, `providers`, `decisionProviders`).

Canonical capabilities in `packages/core/src/extension.ts`:

- `tools:mcp`, `hooks:runtime`, `attention:write`, `sqlite:local`, `settings:own`
- `routes:private`, `routes:public`, `services:background`
- `providers:register`, `decision:register`, `ai:register`
- `ui:web-panel`, `ui:slots`, `themes:register`
- `network:outbound`, `secrets:request`

The host rejects unapproved extensions before importing their code. If an update escalates capabilities beyond the approved set, enablement and loading pause with HTTP `409 Conflict` until you re-approve the new manifest via `fk ext approve <id>`, `POST /api/v1/extensions/:id/approve`, or **Settings → Extensions** on Desktop.

## `@pitchfork/sdk`

Author extensions against `@pitchfork/sdk` (never daemon internals). `@pitchfork/sdk` is a standalone package with zero runtime dependencies and requires Node.js 22 or newer. It exports stable public types alongside authoring helpers: `defineExtension`, `defineCommand`, `defineProvider`, `defineDecisionProvider`, `defineRpcContract`, `assertValidProviderAdapter`, and `PROVIDER_ID_RE`. It also exports `EXTENSION_ID_RE` (lowercase alphanumeric/kebab, max 48 characters) and validates extension ids in `defineExtension`.

In `setup(api)`, an extension can use:

- `api.settings` for typed configuration (`define`, `get`, `update`, `onChange`).
- `api.openSqlite("state")` for an isolated WAL database at `<dataDir>/ext/<id>/state.db`.
- `api.attention` (`create`, `list`, `resolve`, `ack`) scoped to items owned by this extension (requires `attention:write`; creating `secret` items also requires `secrets:request`).
- `api.registerTool` with an explicit `supervisorOnly` boolean. See [MCP and Tools](mcp-and-tools.md) for scoping.
- `api.registerView` and `api.registerAction` for Tier-A views.
- `api.registerPanel` for Tier-B sandboxed web panels.
- `api.registerCommand` / `api.registerCliCommand` for commands.
- `api.registerRoute` mounted at `/ext/<id>/<path>` (private by default).
- `api.registerProvider(defineProvider(adapter))` / `api.unregisterProvider(id)` for custom coding-agent provider adapters (`providers:register`). Validated with `PROVIDER_ID_RE` and `assertValidProviderAdapter`, and cleaned up automatically on unload. Inspect and manage installed coding CLI providers with `fk providers` (`list`, `browse`, `install`, `update`).
- `api.registerDecisionProvider(defineDecisionProvider(provider))` for pluggable decision providers (`decision:register`).
- `api.ai.register({ id, displayName, complete?, transcribe?, status? })` for helper AI services (`ai:register`, 5s text/status and 10s transcribe timeouts).
- `api.net.fetch(url, init?)` for outbound HTTP(S) through Pitchfork's SSRF-checked proxy (`network:outbound`): blocks private, loopback, link-local, metadata IPv4/IPv6 ranges, pins DNS IPs against rebinding, validates redirects manually (max 5), and caps timeouts (30s) and response size (10 MiB).
- `api.registerService` with `start()` and `stop()`.
- `api.unregisterTool(name)`, `api.recheckHook("turn.before_dispatch")`, `api.onEvent(listener)`, and `api.emitUpdate(viewId?: string)` for dynamic lifecycle and live client updates.
- `api.extensionId` and `api.dataDir` expose the extension's validated ID and isolated data directory.
- `api.onHook(hook, handler, options?)` (`turn.before_dispatch`, `turn.after_finish`, `thread.before_fork`, `thread.before_land`, `thread.after_seal`, `hydration.extend`, `tool.before_call`). Trusted built-in policy hooks default to `failPolicy: "closed"`. External extensions default to `failPolicy: "open"` with per-hook timeouts and a per-extension circuit breaker (trips after 5 consecutive failures, routes an operational alert through Main first with a plain-English Attention Dock fallback if Main is unavailable or retries are exhausted, and resets on reload or re-enable).

Manifest assets validated strictly before `import()`:

- `minPitchforkVersion`: strict semver floor checked against the running host version.
- `configSchema`: validated JSON Schema subset enforced before load and on `api.settings.update()`.
- `skills`: relative `.md`/`.markdown` paths read via `O_NOFOLLOW`, vetted fail-closed with `vetSkillMarkdown()`, and added to runtime `skillDirs`.
- `icons`: up to 64 `.svg` assets (max 32 KiB each), reject-only sanitizer (no scripts, event handlers, `<foreignObject>`, XML entities, or external refs), served at `GET /api/v1/extensions/:id/icons/:name.svg` with `Content-Security-Policy: default-src 'none'`.
- `themes`: JSON OKLCH or hex token packs (`themes:register`), validated against WCAG 4.5:1 contrast floor and registered dynamically on Desktop with `source: "extension"`.

For tests, `@pitchfork/sdk/testing` exports `createFakeExtensionApi`, which records registrations and attention items without a daemon.

## HTTP routes and Web Panel assets

Daemon management routes under `/api/v1/extensions*` (auth required):

- `GET /api/v1/extensions`: built-ins, installed extensions, status, and escalated capabilities.
- `POST /api/v1/extensions/reload`: reload external extensions.
- `POST /api/v1/extensions/:id/enable`: enable (returns HTTP `409` if unapproved or capabilities escalated).
- `POST /api/v1/extensions/:id/disable`: disable.
- `POST /api/v1/extensions/:id/approve`: approve current capabilities.
- `GET /api/v1/extensions/:id/panels/:panelId[/<asset>]`: serve local Tier-B panel assets with strict path-traversal rejection, regular-file checks, and unified zero-network security headers.
- `GET /api/v1/extensions/:id/icons/:name.svg`: serve pre-validated extension SVG icons with `default-src 'none'` CSP and `nosniff`.

## Two-tier UI model

- **Tier A (declarative views):** JSON payloads (`kv`, `table`, `list_detail`, `markdown`) rendered natively in Desktop Workbench (`ExtensionViewTab`, with live `extension_updated` refresh, Orbit confirm dialogs, and `allowCustom` select fields) and inspectable via `fk ext view`.
- **Tier B (sandboxed Web Panels):** Local HTML panels opened in Desktop Workbench (`ExtensionPanelTab`) inside `<iframe sandbox="allow-scripts">` (no `allow-same-origin`, opaque origin, `referrerPolicy="no-referrer"`). CSP directives are unified in `@pitchfork/core` (`STRICT_PANEL_CSP` / `PANEL_HTTP_CSP`), keeping `connect-src 'none'` locked. Desktop parses raw HTML with native `DOMParser`, strips attacker-supplied CSP `<meta>`, refresh `<meta>`, and `<base>` tags, injects the strict CSP `<meta>` as the very first child of `<head>`, and injects a frozen nonce-scoped **`pf-panel-rpc/v1`** `window.pitchfork` `postMessage` bridge (`view.get`, `action.invoke`, `route.fetch`, `nav.openFallbackView`, `nav.openExternalUrl`, `theme.get`, plus live `theme` and `update` push events). Bearer tokens never enter iframe URLs or JS. It fails closed without a real `DOMParser`.

## Three reference examples

Copy-installable, zero-dependency ESM examples live in [`examples/extensions/`](../examples/extensions/README.md):

| Example                    | What it shows                                            | Capabilities                  |
| -------------------------- | -------------------------------------------------------- | ----------------------------- |
| `custom-decision-provider` | Deterministic keyword-rule `DecisionModelProvider`       | `decision:register`           |
| `ops-status-view`          | Declarative Tier-A `kv` view, CLI command, and notices   | `ui:slots`, `attention:write` |
| `metrics-panel`            | Tier-B sandboxed HTML panel using Orbit theme CSS tokens | `ui:web-panel`                |

Test all three through the real loader:

```sh
FK_TEST_PI_OFFLINE=1 pnpm exec vitest run packages/runtime/test/reference-extensions.test.ts
```

## Decision model providers

Extensions register custom decision providers with `api.registerDecisionProvider()`. The built-in `triage` extension registers 7 built-in providers (`llmgw`, `openai-compatible`, `ollama`, `openai`, `anthropic`, `gemini`, and `heuristic`) and exposes `GET /ext/triage/decision-providers` and `POST /ext/triage/decision-providers/test`. See [Providers](providers.md) and [Built-in Extensions](builtin-extensions.md).

## Built-ins and tasks

The daemon loads 32 built-in registrations in `packages/cli/src/extensions/builtins.ts` (31 unconditional plus conditional `createBuiltinProvidersExtension`). See [Built-in Extensions](builtin-extensions.md) for the complete catalog. Note that `tasks` only stores the per-owner composer send-next queue, not a global task pool. See [Composer](composer.md).

## Automations

Scripts receive `PITCHFORK_MCP_URL`, a scoped `PITCHFORK_MCP_TOKEN` (revoked after the run), `PITCHFORK_STATE_FILE`, and `PITCHFORK_SOCKET` when a Unix socket is active. Agent runs use `batched`, `urgent`, or `silent` wake tiers. A silent Worker lands quietly only when its trimmed final message is exactly `[PASS]`. Check `fk automations runs <name>` for history. See [Automations](automations.md).

## Next steps

- Browse the built-in catalog: [Built-in Extensions](builtin-extensions.md)
- Understand tool exposure: [MCP and Tools](mcp-and-tools.md)
- Secure credentials and policy: [Secrets and Guardrails](secrets-and-guardrails.md)
