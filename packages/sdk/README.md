# `@pitchfork/sdk`

Public TypeScript SDK and testing helpers for Pitchfork extensions.
This package has zero runtime dependencies and requires Node.js 22 or newer.

Full documentation: [https://pitchfork.work/docs/extensions/](https://pitchfork.work/docs/extensions/)

## Install

```sh
npm install @pitchfork/sdk
```

## Quickstart: `defineExtension`

```ts
import { defineExtension } from "@pitchfork/sdk";

export default defineExtension({
  id: "hello-ext",
  name: "Hello Extension",
  version: "0.1.0",
  description: "Adds a greeting MCP tool.",
  setup(api) {
    api.registerTool(
      {
        name: "hello",
        description: "Return a short greeting.",
        supervisorOnly: false,
      },
      async () => ({ message: "Hello from Pitchfork!" }),
    );
  },
});
```

## Quickstart: `defineProvider`

Use `defineProvider` to validate a coding-agent `ProviderAdapter` before calling `api.registerProvider()`.
Declare `"providers:register"` in your `pitchfork.json` manifest capabilities.

```ts
import { defineExtension, defineProvider } from "@pitchfork/sdk";

const adapter = defineProvider({
  id: () => "my-provider",
  capabilities: () => ({
    steerMode: "queue",
    supportsResume: false,
    supportsUsage: false,
    permissionModes: ["ask"],
    reasoningLevels: [],
  }),
  health: async () => ({ status: "ready", version: "0.1.0" }),
  listModels: async () => [],
  startSegment: async (config) => ({
    segmentId: config.segmentId,
    ownerId: config.ownerId,
    provider: "my-provider",
    restorable: false,
  }),
  resumeSegment: async (segment) => ({
    segmentId: segment.id,
    ownerId: segment.ownerId,
    provider: "my-provider",
    restorable: false,
  }),
  sendTurn: async function* () {
    yield { kind: "turn_completed", status: "completed", finalText: "ok" };
  },
  steerTurn: async function* () {},
  resolveInteraction: async () => {},
  stopSegment: async () => {},
});

export default defineExtension({
  id: "my-provider-ext",
  name: "My Provider",
  version: "0.1.0",
  description: "Registers a custom coding-agent provider.",
  setup(api) {
    api.registerProvider(adapter);
  },
});
```

Use `defineDecisionProvider` with `api.registerDecisionProvider()` (capability `"decision:register"`) for pluggable decision models.

## Testing with `@pitchfork/sdk/testing`

`createFakeExtensionApi()` records registrations and simulates settings and attention ownership without a running daemon.

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeExtensionApi } from "@pitchfork/sdk/testing";
import ext from "./index.js";

test("registers expected tool", async () => {
  const { api, registrations } = createFakeExtensionApi("hello-ext");
  await ext.setup(api);
  assert.deepEqual(registrations, [{ kind: "tool", id: "hello" }]);
});
```

## CLI Workflow

Scaffold, test, install, and approve local extensions with `fk ext`:

```sh
fk ext new my-ext --template tool
cd my-ext && node --test
fk ext install .
fk ext approve my-ext
fk ext enable my-ext
fk ext reload
fk ext doctor
```

Use `fk providers` (`list`, `browse`, `install <id>`, `update <id>`, `update --all`, `update --check`) to inspect and manage coding CLI providers.

## License

MIT
