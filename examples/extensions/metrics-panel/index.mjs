/**
 * @type {import("@pitchfork/sdk").ExtensionDefinition}
 */
const extension = {
  id: "metrics-panel",
  name: "Metrics Panel",
  version: "1.0.0",
  description: "Tier-B sandboxed web panel showing static local metrics.",
  setup(api) {
    api.registerPanel({
      id: "metrics",
      title: "Metrics",
      description: "Static local metrics panel.",
      asset: "panel.html",
    });
  },
};

export default extension;
