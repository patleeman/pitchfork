// Apply the saved theme before first paint so the window never flashes.
try {
  const prefs = JSON.parse(localStorage.getItem("pitchfork.desktop.prefs") || "{}");
  const lightThemes = { mist: 1, alabaster: 1 };
  // Only scenes defining both light and dark variants support a light mode override.
  const dualScenes = { "kyoto-garden": 1, "tonights-sky": 1 };
  const aliases = {
    "cabin-aurora": "aurora-fjord",
    "zen-garden": "kyoto-garden",
    miami: "miami-1985",
  };
  const rawTheme = prefs.theme || "mineral";
  const theme = aliases[rawTheme] || rawTheme;
  const prefMode = prefs.appearance && prefs.appearance.mode;
  const isLight =
    Boolean(lightThemes[theme]) || (Boolean(dualScenes[theme]) && prefMode === "light");
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.mode = isLight ? "light" : "dark";
  root.classList.toggle("dark", !isLight);
  root.classList.toggle("light", isLight);
} catch {
  // Ignore unavailable storage before hydration.
}
