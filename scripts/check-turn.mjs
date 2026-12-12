#!/usr/bin/env node
// Play together must ship no TURN server and no TURN credential: the relay's
// servers arrive at runtime from /api/turn, and only for a guest whose direct
// attempt failed (docs/CFTURN-p2p-spec.md). This fails when a turn: or turns:
// URL, or a Cloudflare TURN variable, shows up in anything the site serves.
// The function itself, under api/, is the one place allowed to name them.
//
// Run: node scripts/check-turn.mjs

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site");
const TEXT = /\.(html|js|mjs|css|json|webmanifest|txt|xml)$/;

// A URL, not prose: "turn:" followed by a host or address.
const TURN_URL = /\bturns?:(?:\/\/)?[A-Za-z0-9[]/;
const SECRET_NAMES = /CF_TURN_KEY_ID|CF_TURN_API_TOKEN/;

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "api" || name === "node_modules") continue;
      yield* files(full);
    } else if (TEXT.test(name)) {
      yield full;
    }
  }
}

const failures = [];
let count = 0;
for (const file of files(ROOT)) {
  count++;
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (TURN_URL.test(line)) failures.push(`${relative(ROOT, file)}:${i + 1}: a turn: URL`);
      if (SECRET_NAMES.test(line)) failures.push(`${relative(ROOT, file)}:${i + 1}: a TURN credential variable`);
    });
}

if (failures.length) {
  console.error("TURN check failed: the served site must hold no TURN server or credential.");
  failures.forEach((f) => console.error(`  - ${f}`));
  process.exit(1);
}

console.log(`turn ok: ${count} served files, no turn: URL and no TURN credential outside api/.`);
