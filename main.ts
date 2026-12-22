// Sandbox entrypoint for predicted-crypto-race-02.
//
// The sandbox runs offline with no secrets. Its only job is to hand the
// bind receipt (PREDICTED.json, committed at the repo root) to the grader
// byte-for-byte, so the receipt signature verifies exactly as issued.
// All live trading happens outside the sandbox in bot.mjs.

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// The receipt may sit next to this file (normal repo layout), at the
// sandbox mount point, or in the working directory, depending on how the
// grader stages the repo. Check in that order.
const candidates = [
  join(here, "PREDICTED.json"),
  "/bot/PREDICTED.json",
  join(process.cwd(), "PREDICTED.json"),
];

const source = candidates.find((path) => existsSync(path));
if (!source) {
  console.error(
    "PREDICTED.json not found; searched:\n" +
      candidates.map((path) => `  - ${path}`).join("\n"),
  );
  process.exit(1);
}

const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
try {
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(source, join(outputDir, "PREDICTED.json"));
} catch (error) {
  console.error(`failed to copy ${source} into ${outputDir}: ${error.message}`);
  process.exit(1);
}
console.log(`copied PREDICTED.json from ${source} to ${outputDir}`);
