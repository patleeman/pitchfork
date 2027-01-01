import "@fontsource-variable/inter";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installMacosFunctionKeyGuard } from "./lib/macos-key-guard";
import "./styles/theme.css";
import "./styles/markdown-code-highlight.css";
import "./styles/shell.css";
import "./styles/theme-glass.css";

installMacosFunctionKeyGuard();

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
