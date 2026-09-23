#!/usr/bin/env node
// Prints generated questions from scripts/facts.json, for checking by eye.
// The same generator the API runs, over the same facts the seed loads.
//
// Run: node scripts/sample-questions.mjs [count] [template]

import { readFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, TEMPLATES } from "../main-site/api/_lib/questions.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const facts = JSON.parse(readFileSync(join(ROOT, "scripts", "facts.json"), "utf8"));

const count = Number(process.argv[2] ?? 20);
const only = process.argv[3];
if (only && !TEMPLATES[only]) {
  console.error(`unknown template ${only}; one of ${Object.keys(TEMPLATES).join(", ")}`);
  process.exit(1);
}

const stations = facts.stations.map((s, id) => ({ id, ...s }));
const lines = facts.lines.filter((l) => l.opened_date);
const templates = only ? { [only]: TEMPLATES[only] } : TEMPLATES;

// A run's worth at a time, so repeats within a run show up if they happen.
const used = new Set();
const seen = {};
const asked = [];
for (let n = 1; n <= count; n++) {
  if (n % 10 === 1) {
    used.clear();
    asked.length = 0;
  }
  const q = only
    ? templates[only].make({ stations, lines, used, rng: randomInt, thisYear: new Date().getFullYear() })
    : generate({ stations, lines, used, asked, rng: randomInt });
  if (q) asked.push(q.template);
  if (!q) {
    console.log(`${n}. (nothing could be made)`);
    continue;
  }
  used.add(q.subject);
  seen[q.template] = (seen[q.template] ?? 0) + 1;
  const bad = new Set(q.options).size !== 4 || q.options.some((o) => !o) || q.answer_index < 0;
  console.log(`${n}. [${q.template}] ${q.prompt}${bad ? "   <-- BAD OPTIONS" : ""}`);
  q.options.forEach((o, i) => console.log(`     ${i === q.answer_index ? "*" : " "} ${o}`));
  console.log(`     ${q.fact}\n`);
}
console.log(Object.entries(seen).map(([t, n]) => `${t} ${n}`).join(", "));
