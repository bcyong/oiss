import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { runDay } from "@oiss/sim";
import { gtinCheckDigitOk, makeChecker, type SchemaSet } from "../src/recordCheck.ts";

const repo = resolve(import.meta.dirname, "../..");
const schemas: SchemaSet = Object.fromEntries(
  readdirSync(resolve(repo, "schemas"))
    .filter((d) => /^v\d+\.\d+$/.test(d))
    .map((d) => [d.slice(1), Object.fromEntries(readdirSync(resolve(repo, "schemas", d)).filter((f) => f.endsWith(".schema.json")).map((f) => [f, JSON.parse(readFileSync(resolve(repo, "schemas", d, f), "utf8"))]))]),
);
const check = makeChecker(schemas);
const example = (kind: string, f: string) => JSON.parse(readFileSync(resolve(repo, "examples", kind, f), "utf8"));

test("the GS1 check digit is worked out as oiss-validate does", () => {
  assert.ok(gtinCheckDigitOk("00012345600012"));
  assert.ok(!gtinCheckDigitOk("00012345600013"));
  assert.ok(!gtinCheckDigitOk("abc"));
});

test("every valid example passes, as in oiss-validate", () => {
  for (const f of readdirSync(resolve(repo, "examples/valid")).filter((x) => x.endsWith(".json"))) assert.deepEqual(check(example("valid", f)), [], f);
});

test("every invalid example fails, for the rule its README names", () => {
  const readme = readFileSync(resolve(repo, "examples/invalid/README.md"), "utf8");
  const files = readdirSync(resolve(repo, "examples/invalid")).filter((x) => x.endsWith(".json"));
  assert.ok(files.length >= 10);
  for (const f of files) {
    const problems = check(example("invalid", f));
    assert.ok(problems.length > 0, `${f} passed`);
    // The README says which rule each breaks: a named OISS rule, or "schema ..." for a JSON Schema error.
    const why = new RegExp(`\`${f.replace(".", "\\.")}\` \\| [^|]*\\(([^)]+)\\)`).exec(readme)?.[1] ?? "";
    const rule = why.startsWith("schema") ? "schema" : why;
    assert.ok(rule, `${f} has a reason in the README`);
    assert.ok(problems.some((p) => p.rule === rule), `${f}: expected ${rule}, got ${problems.map((p) => `${p.rule} ${p.path} ${p.message}`).join("; ")}`);
  }
});

test("every record of the simulator's day is valid", () => {
  const sim = runDay({ seed: 20261117, date: "2026-11-17" });
  const r = sim.records;
  const all = [r.storeLayout, ...r.shelfObservations, ...r.zoneMetrics, ...r.shopperPaths, ...(r.evidence ?? []), ...(r.incidents ?? []), ...(r.tasks ?? [])];
  const bad = all.map((x) => [x.id, check(x)] as const).filter(([, p]) => p.length);
  assert.deepEqual(bad.slice(0, 3), []);
});

test("problems say where, what and which rule, with the path as oiss-validate writes it", () => {
  const zm = example("valid", "zone-metric.json");
  const reversed = { ...zm, data: { ...zm.data, window: { start: zm.data.window.end, end: zm.data.window.start } } };
  assert.deepEqual(check(reversed), [{ path: "data.window", message: "start is after end", rule: "window-order" }]);
  const { window, ...noWindow } = zm.data;
  void window;
  const missing = check({ ...zm, data: noWindow });
  assert.ok(missing.some((p) => p.rule === "schema" && p.path === "data.window"), JSON.stringify(missing));
  assert.deepEqual(check({ ...zm, oissversion: "9.9" }).map((p) => p.rule), ["unsupported-version"]);
});
