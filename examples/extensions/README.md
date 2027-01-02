# Reference Extensions

Three small examples show how to build extensions with `@pitchfork/sdk`.
Each one loads through the same host path as a real user extension.

## The three examples

| Extension                  | What it shows                                                                                                       | Capabilities                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `custom-decision-provider` | A deterministic, keyword-rule decision provider.                                                                    | `decision:register`           |
| `ops-status-view`          | A declarative Tier-A status view and CLI status command. It creates its own attention notices with `api.attention`. | `ui:slots`, `attention:write` |
| `metrics-panel`            | A Tier-B sandboxed web panel with `window.pitchfork` (`pf-panel-rpc/v1`) live theme/update sync and zero network.   | `ui:web-panel`                |

## How to install and run them

These three examples are standalone ESM modules. They export a plain
`ExtensionDefinition` object as the default export and use JSDoc `@type`
imports for SDK type hints, so they need no build step and no `node_modules`.

1. Build the host once: `pnpm build`.
2. Install, review, approve, enable, and reload through the CLI:

   ```sh
   fk ext install examples/extensions/metrics-panel
   fk ext approve metrics-panel
   fk ext enable metrics-panel
   fk ext reload
   fk ext doctor
   ```

   The host refuses unapproved extensions and computes a SHA-256 content digest
   over the staged directory before importing any code. Never pass `--approve`
   automatically without reviewing the capability card.
3. Open the view or panel in Desktop Workbench, Library, or via `fk ext view`.

Compiled package extensions that are bundled with their own dependencies can
instead import the authoring helpers from `"@pitchfork/sdk"`, for example
`defineExtension`, `defineDecisionProvider`, and `defineCommand`. The helper
`defineCommand` adds `--help`/`-h` handling for you. These standalone `.mjs`
examples skip the helpers on purpose so they stay copy-installable.

## How to test them

Run the integration test from the repo root:

```sh
FK_TEST_PI_OFFLINE=1 pnpm exec vitest run packages/runtime/test/reference-extensions.test.ts
```

The test copies all three real folders from `examples/extensions/` into a
temporary `<dataDir>/extensions/` outside the repo, writes explicit
`registry.json` approvals, and loads them through `loadExternalExtensions()`.
It checks manifests, realpath containment, registration, the decision
provider, Tier-A view + command + attention ownership, the Tier-B panel
asset, and fail-closed unapproved loads. No personal paths or secrets are used.
