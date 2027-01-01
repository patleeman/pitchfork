/**
 * Tier-A status view with a CLI status command and extension-owned attention notices.
 * @type {import("@pitchfork/sdk").ExtensionDefinition}
 */
const extension = {
  id: "ops-status-view",
  name: "Ops Status View",
  version: "1.0.0",
  description: "Declarative Tier-A status view with attention notices and a status command.",
  async setup(api) {
    const statusEntries = async () => {
      const items = await api.attention.list();
      return [
        { key: "extension", value: "ops-status-view" },
        { key: "open notices", value: String(items.length) },
        { key: "mode", value: "local" },
      ];
    };

    api.registerView(
      { id: "status", title: "Ops Status", description: "Local ops status.", kind: "kv" },
      async () => ({ kind: "kv", title: "Ops Status", entries: await statusEntries() }),
    );

    /**
     * Plain CLI command spec, copy-installable with no SDK import at runtime.
     * @type {import("@pitchfork/sdk").ExtensionCliCommandSpec}
     */
    const statusCommand = {
      name: "ops-status",
      description: "Show ops status and raise a notice.",
      usage: "ops-status [--notice] [--ack]",
      async run(args) {
        if (args.includes("--help") || args.includes("-h")) {
          return {
            ok: true,
            output: `${statusCommand.usage}\n${statusCommand.description}`,
          };
        }
        let notice = "";
        if (args.includes("--ack")) {
          const items = await api.attention.list();
          if (items[0]) await api.attention.ack(items[0].id);
        }
        if (args.includes("--notice")) {
          const item = await api.attention.create({
            kind: "notice",
            title: "Ops status checked",
            body: "Status command ran.",
            dedupeKey: "status-check",
          });
          notice = `\nNotice: ${item.id}`;
        }
        const entries = await statusEntries();
        return {
          ok: true,
          output: entries.map((e) => `${e.key}: ${e.value}`).join("\n") + notice,
        };
      },
    };

    api.registerCliCommand(statusCommand);
  },
};

export default extension;
