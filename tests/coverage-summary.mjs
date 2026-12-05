// Adds up Chrome's coverage from the browser tests: how many POS functions and how much of the POS code ran.
import {readdirSync, readFileSync, existsSync, writeFileSync} from "node:fs";
const out = [];
for (const [f, label] of [["results/vitest.json", "Unit, database and stress tests"], ["results/playwright.json", "Browser tests (desktop + tablet)"]]) {
  if (!existsSync(f)) continue; const j = JSON.parse(readFileSync(f, "utf8"));
  const pass = j.numPassedTests ?? j.stats?.expected ?? 0, fail = j.numFailedTests ?? j.stats?.unexpected ?? 0;
  out.push(`${label}: ${pass} passed, ${fail} failed`);
}
if (out.length) { console.log(out.join("\n")); if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, "### Tests\n\n" + out.map(l => "- " + l).join("\n") + "\n\n", {flag: "a"}); }
const dir = "results/coverage";
if (!existsSync(dir)) { console.log("No coverage data."); process.exit(0); }
const fns = new Map(); let total = 0;
for (const f of readdirSync(dir)) for (const e of JSON.parse(readFileSync(`${dir}/${f}`, "utf8"))) for (const fn of e.functions) {
  if (!fn.functionName || fn.functionName === "") continue;
  const r = fn.ranges[0], key = fn.functionName + "@" + r.startOffset;
  const ran = fn.ranges[0].count > 0;
  fns.set(key, (fns.get(key) || false) || ran);
}
const names = [...fns.entries()], ran = names.filter(([, v]) => v).length;
const lines = [`POS functions run by the browser tests: ${ran} of ${names.length} (${(100 * ran / names.length).toFixed(1)}%)`];
lines.push("Not run (first 40): " + names.filter(([, v]) => !v).map(([k]) => k.split("@")[0]).slice(0, 40).join(", "));
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, "### Coverage\n\n" + lines.map(l => "- " + l).join("\n") + "\n", {flag: "a"});
