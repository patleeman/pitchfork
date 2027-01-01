import { spawnSync } from "node:child_process";
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Builds the real Pitchfork Desktop SPA (apps/desktop, vite base "./") and
// copies it into apps/site/public/demo-app/, which Astro then copies into
// dist/demo-app/. Generated output is gitignored; never commit it.
// Type checking stays a desktop gate; this script only needs the bundle.
const siteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const desktopDir = path.resolve(siteDir, "..", "desktop");
const viteBin = path.join(desktopDir, "node_modules", ".bin", "vite");
const desktopDist = path.join(desktopDir, "dist");
const target = path.join(siteDir, "public", "demo-app");

if (!existsSync(viteBin)) {
  console.error(
    `build-demo: Vite not found at ${viteBin}. Install apps/desktop dependencies first (pnpm --dir ../desktop install).`,
  );
  process.exit(1);
}

const build = spawnSync(viteBin, ["build", "--base", "./"], {
  cwd: desktopDir,
  stdio: "inherit",
});
if (build.status !== 0) {
  console.error(`build-demo: desktop Vite build failed (exit ${build.status ?? "unknown"}).`);
  process.exit(build.status ?? 1);
}
if (!existsSync(path.join(desktopDist, "index.html"))) {
  console.error("build-demo: desktop build produced no dist/index.html.");
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
cpSync(desktopDist, target, { recursive: true });
console.log(`build-demo: copied ${desktopDist} -> ${target}`);
