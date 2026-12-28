// Meridian Ember Crypto — sandbox entrypoint.
// The grading sandbox runs offline with no secrets; this file only copies the
// bind-by-receipt file to the output directory, byte for byte.
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = ["/bot/PREDICTED.json", join(here, "PREDICTED.json"), "PREDICTED.json"];
const source = candidates.find((path) => existsSync(path));
if (!source) {
  throw new Error("PREDICTED.json not found beside main.ts or at /bot/PREDICTED.json");
}
const size = statSync(source).size;
if (size === 0 || size > 16384) {
  throw new Error(`PREDICTED.json size ${size} outside the 1..16384 byte bind limit`);
}
mkdirSync("/output", { recursive: true });
copyFileSync(source, "/output/PREDICTED.json");
console.log(`copied ${source} (${size} bytes) to /output/PREDICTED.json`);
