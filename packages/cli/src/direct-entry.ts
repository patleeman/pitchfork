import fs from "node:fs";
import { fileURLToPath } from "node:url";

export function isDirectEntry(url: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(url));
  } catch {
    return url === `file://${process.argv[1]}`;
  }
}
