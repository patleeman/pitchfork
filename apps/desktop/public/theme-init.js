// Apply the saved theme before first paint so the window never flashes.
try {
  const hasOwn = Object.prototype.hasOwnProperty;
  const lightThemes = { mist: 1, alabaster: 1 };
  const embedThemes = { mineral: 1, mist: 1, cobalt: 1, spruce: 1, alabaster: 1 };
  const params = new URLSearchParams(window.location.search);
  let theme = "mineral";
  let isLight = false;
  if (params.get("embed") === "1") {
    const requested = params.get("theme");
    theme = requested && hasOwn.call(embedThemes, requested) ? requested : "mineral";
    isLight = hasOwn.call(lightThemes, theme);
  } else {
    const prefs = JSON.parse(localStorage.getItem("pitchfork.desktop.prefs") || "{}");
    // Only scenes defining both light and dark variants support a light mode override.
    const dualScenes = { "kyoto-garden": 1, "tonights-sky": 1 };
    const aliases = {
      "cabin-aurora": "aurora-fjord",
      "zen-garden": "kyoto-garden",
      miami: "miami-1985",
    };
    const rawTheme = prefs.theme || "mineral";
    theme = hasOwn.call(aliases, rawTheme) ? aliases[rawTheme] : rawTheme;
    const prefMode = prefs.appearance && prefs.appearance.mode;
    isLight =
      hasOwn.call(lightThemes, theme) || (hasOwn.call(dualScenes, theme) && prefMode === "light");
  }
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.mode = isLight ? "light" : "dark";
  root.classList.toggle("dark", !isLight);
  root.classList.toggle("light", isLight);
} catch {
  // Ignore unavailable storage before hydration.
}
