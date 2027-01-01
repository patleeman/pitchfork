// Renders the trident emblem SVG to the 1024px PNG that `tauri icon` expands
// into every bundle size (.icns, .ico and the PNG set).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";

const dir = path.resolve(import.meta.dirname, "../src-tauri/icons");
const svg = readFileSync(path.join(dir, "source.svg"), "utf8");
const png = new Resvg(svg, { fitTo: { mode: "width", value: 1024 } }).render().asPng();
writeFileSync(path.join(dir, "source.png"), png);
writeFileSync(path.join(dir, "icon.png"), png);
console.log(`Wrote ${png.byteLength} bytes to ${path.join(dir, "source.png")}`);
