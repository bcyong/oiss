import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { runDay } from "@oiss/sim";
import { runTool } from "../src/assistant/tools.ts";
import { indexDay, secondsOf } from "../src/day.ts";
import { fromDayFiles, parseValues, readTexts, type LoadedText } from "../src/explorerLoad.ts";
import type { DayFiles } from "../src/load.ts";

const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const golden: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "golden", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster };
const jsonl = (rs: unknown[]) => rs.map((r) => JSON.stringify(r)).join("\n") + "\n";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The simulator's day as a day folder: one file per record type, the item master and a manifest of counts and hashes. */
function dayFolder(files: DayFiles = golden): LoadedText[] {
  const r = files.records;
  const lists: [string, unknown[]][] = [
    ["shelf-observations.jsonl", r.shelfObservations],
    ["zone-metrics.jsonl", r.zoneMetrics],
    ["shopper-paths.jsonl", r.shopperPaths],
    ["evidence.jsonl", r.evidence ?? []],
    ["incidents.jsonl", r.incidents ?? []],
    ["tasks.jsonl", r.tasks ?? []],
    ["items.jsonl", r.itemRecords ?? []],
    ["prices.jsonl", r.prices ?? []],
    ["feed-status.jsonl", r.feedStatuses ?? []],
    ["sales-summaries.jsonl", r.salesSummaries ?? []],
    ["inventory.jsonl", r.inventory ?? []],
    ["store-profile.jsonl", r.storeProfiles ?? []],
  ];
  const texts: LoadedText[] = [{ name: "store-layout.json", text: JSON.stringify(r.storeLayout) }, ...lists.map(([name, rs]) => ({ name, text: jsonl(rs) }))];
  const manifest = { store: files.store, date: files.date, files: Object.fromEntries(texts.map((t) => [t.name, { records: t.name.endsWith(".json") ? 1 : t.text.split("\n").filter(Boolean).length, sha256: sha256(t.text) }])) };
  return [...texts, { name: "item-master.json", text: JSON.stringify(files.itemMaster) }, { name: "manifest.json", text: JSON.stringify(manifest) }].map((t) => ({ ...t, name: `${files.store}/${files.date}/${t.name}` }));
}

/**
 * The simulator's day reduced to what the schemas require: a StoreLayout with only its store and zones, and
 * ZoneMetrics without the metrics or confidence they may leave out. Any producer may write a day like this.
 */
function bareDay(): LoadedText[] {
  const layout = structuredClone(golden.records.storeLayout) as unknown as { data: Record<string, unknown> };
  for (const k of ["fixtures", "shelves", "facings", "cameras", "planogramVersion"]) delete layout.data[k];
  delete (layout.data.store as Record<string, unknown>).storeNumber;
  const metrics = golden.records.zoneMetrics.filter((m) => m.data.location.zone === "front-end").slice(0, 12).map((m) => {
    const c = structuredClone(m) as unknown as { data: Record<string, unknown> & { metrics: Record<string, unknown> } };
    delete c.data.metrics.avgWaitSeconds;
    delete c.data.confidence;
    return c;
  });
  return [{ name: "store-layout.json", text: JSON.stringify(layout) }, { name: "zone-metrics.jsonl", text: jsonl(metrics) }];
}

test("a value is read as JSON, a JSON array or JSON Lines, and a bad line is reported by its number", () => {
  assert.deepEqual(parseValues("a", '{"x": 1}').values, [{ x: 1 }]);
  assert.deepEqual(parseValues("a", '﻿[{"x": 1}, {"x": 2}]').values, [{ x: 1 }, { x: 2 }]);
  const lines = parseValues("day.jsonl", '{"x": 1}\n\n{"x": 2\n{"x": 3}\n');
  assert.deepEqual(lines.values, [{ x: 1 }, { x: 3 }]);
  assert.equal(lines.problems.length, 1);
  assert.match(lines.problems[0]!, /^day\.jsonl, line 3: not JSON/);
  assert.deepEqual(parseValues("a", "  \n ").values, []);
});

test("a day folder loads as it is, checked against its manifest", async () => {
  const data = await readTexts(dayFolder());
  assert.deepEqual(data.problems, []);
  assert.equal(data.files?.store, golden.store);
  assert.equal(data.files?.date, golden.date);
  assert.equal(data.files?.origin, "imported");
  assert.equal(data.files?.itemMaster.items.length, golden.itemMaster.items.length);
});

test("a day folder that changed after its manifest was written says so", async () => {
  const folder = dayFolder();
  const zm = folder.find((f) => f.name.endsWith("zone-metrics.jsonl"))!;
  zm.text = zm.text.replace(/"queueLength":\s*\d+/, '"queueLength": 99');
  const changed = await readTexts(folder);
  assert.ok(changed.problems.some((p) => /zone-metrics\.jsonl doesn't match the SHA-256/.test(p)), changed.problems.join("\n"));
  const missing = await readTexts(dayFolder().filter((f) => !f.name.endsWith("zone-metrics.jsonl")));
  assert.ok(missing.problems.some((p) => /lists zone-metrics\.jsonl with \d+ records, but it wasn't loaded/.test(p)));
});

test("a StoreLayout with only what the schema requires loads, its optional lists read as empty", async () => {
  const data = await readTexts(bareDay());
  assert.deepEqual(data.problems, []);
  const layout = data.files!.records.storeLayout.data;
  assert.deepEqual([layout.fixtures, layout.shelves, layout.facings, layout.cameras], [[], [], [], []]);
  assert.ok(layout.zones.length > 0);
  assert.ok(data.notes.some((n) => /no item master/.test(n)), "no item master is a note, not a problem");
  assert.ok(indexDay(data.files!));
});

test("the agents say only what records give when a metric is left out", async () => {
  const data = await readTexts(bareDay());
  const day = indexDay(data.files!);
  const last = Math.max(...data.records.filter((r) => r.type !== "oiss.StoreLayout").map((r) => secondsOf(day, r.time)));
  const front = runTool(day, last, "front_end", "front_end_status", {}) as { answer: string };
  assert.doesNotMatch(front.answer, /undefined| of 0 /, front.answer);
  assert.match(front.answer, /can't be checked/);
  // No other stores were loaded, and none are simulated for imported records.
  const compare = runTool(day, last, "store_insights", "compare_stores", {}, { peers: [] }) as { error?: string };
  assert.match(compare.error!, /aren't available/);
});

test("records without a StoreLayout are listed, with a note that the agents need one", async () => {
  const data = await readTexts([{ name: "pasted", text: jsonl(golden.records.zoneMetrics.slice(0, 4)) }]);
  assert.equal(data.records.length, 4);
  assert.equal(data.files, undefined);
  assert.ok(data.notes.some((n) => /no StoreLayout record/.test(n)));
});

test("other record types are listed but not indexed, and anything else is skipped with one line per file", async () => {
  const layout = JSON.stringify(sim.records.storeLayout);
  const vendorType = { specversion: "1.0", id: "vendor-1", source: "urn:oiss:demo-001:vendor", type: "com.example.FloorHazard", time: "2026-11-17T10:00:00-08:00", oissversion: "0.2", oissstore: "demo-001", data: { provenance: { system: "x" } } };
  const data = await readTexts([
    { name: "store-layout.json", text: layout },
    { name: "hazards.jsonl", text: jsonl([vendorType]) },
    { name: "vendor/mock-vendor-a-shelf-scans.ndjson", text: jsonl([{ mission: 1 }, { mission: 2 }]) },
    { name: "again.jsonl", text: jsonl([vendorType]) },
  ]);
  assert.equal(data.other.length, 1);
  assert.equal(data.other[0]!.type, "com.example.FloorHazard");
  const why = (reason: string) => data.unread.find((u) => u.reason === reason);
  assert.match(why("not-a-record")!.message, /mock-vendor-a-shelf-scans\.ndjson: isn't OISS records/);
  assert.equal(why("not-a-record")!.count, 2);
  assert.ok(why("not-a-record")!.samples!.length > 0, "a sample of what was skipped");
  assert.deepEqual(why("repeated-id")!.ids, ["vendor-1"]);
  assert.deepEqual(why("unknown-type")!.ids, ["vendor-1"], "listed, but the agents don't read it");
  assert.ok(data.files, "a StoreLayout makes a day");
  assert.equal(data.files!.records.zoneMetrics.length, 0);
});

test("the simulator's day loads from its files just as the sample day does", async () => {
  const r = golden.records;
  const texts: LoadedText[] = [
    { name: "store-layout.json", text: JSON.stringify(r.storeLayout) },
    { name: "shelf-observations.jsonl", text: jsonl(r.shelfObservations) },
    { name: "zone-metrics.jsonl", text: jsonl(r.zoneMetrics) },
    { name: "shopper-paths.jsonl", text: jsonl(r.shopperPaths) },
    { name: "evidence.jsonl", text: jsonl(r.evidence ?? []) },
    { name: "incidents.jsonl", text: jsonl(r.incidents ?? []) },
    { name: "tasks.jsonl", text: jsonl(r.tasks ?? []) },
    { name: "items.jsonl", text: jsonl(r.itemRecords ?? []) },
    { name: "prices.jsonl", text: jsonl(r.prices ?? []) },
    { name: "store-profile.json", text: JSON.stringify(r.storeProfiles![0]) },
    { name: "feed-status.jsonl", text: jsonl(r.feedStatuses ?? []) },
    { name: "sales-summaries.jsonl", text: jsonl(r.salesSummaries ?? []) },
    { name: "inventory.jsonl", text: jsonl(r.inventory ?? []) },
    { name: "item-master.json", text: JSON.stringify(golden.itemMaster) },
  ];
  const read = await readTexts(texts);
  const sample = fromDayFiles(golden);
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.records.map((x) => x.id), sample.records.map((x) => x.id));
  assert.equal(read.files!.itemMaster.items.length, golden.itemMaster.items.length);
  assert.equal(indexDay(read.files!).facings.length, indexDay(golden).facings.length);
});

test("records the agents can't read are listed, said why, and left out of what the agents read", async () => {
  const zm = golden.records.zoneMetrics.slice(0, 3).map((r) => structuredClone(r));
  zm[0]!.oissversion = "0.9";
  const otherStore = { ...structuredClone(golden.records.storeLayout), id: "layout-elsewhere", oissstore: "store-elsewhere" };
  const data = await readTexts([{ name: "store-layout.json", text: JSON.stringify(golden.records.storeLayout) }, { name: "other-layout.json", text: JSON.stringify(otherStore) }, { name: "zone-metrics.jsonl", text: jsonl(zm) + "{not json\n" }]);
  const why = (reason: string) => data.unread.find((u) => u.reason === reason);
  assert.deepEqual(why("unknown-version")!.ids, [zm[0]!.id]);
  assert.match(why("unknown-version")!.message, /0\.9/);
  assert.deepEqual(why("other-store")!.ids, ["layout-elsewhere"]);
  assert.match(why("not-json")!.samples![0]!, /zone-metrics\.jsonl, line 4/);
  assert.ok(data.problems.some((p) => /line 4: not JSON/.test(p)));
  // Listed, all three ZoneMetrics, but the agents read only the two they can.
  assert.equal(data.records.filter((r) => r.type === "oiss.ZoneMetric").length, 3);
  assert.deepEqual(data.files!.records.zoneMetrics.map((r) => r.id), [zm[1]!.id, zm[2]!.id]);
});

test("several store days load one at a time, the biggest first, and any can be picked", async () => {
  const next = runDay({ seed: 20261118, date: "2026-11-18" });
  const days: DayFiles = { ...golden, records: { ...golden.records, zoneMetrics: [...golden.records.zoneMetrics, ...next.records.zoneMetrics.slice(0, 5)] } };
  const texts = [{ name: "store-layout.json", text: JSON.stringify(golden.records.storeLayout) }, { name: "zone-metrics.jsonl", text: jsonl(days.records.zoneMetrics) }, { name: "tasks.jsonl", text: jsonl(golden.records.tasks!.slice(0, 3)) }];
  const first = await readTexts(texts);
  assert.deepEqual(first.days.map((d) => d.date), ["2026-11-17", "2026-11-18"]);
  assert.equal(first.day, `${golden.store}|2026-11-17`);
  assert.equal(first.files!.date, "2026-11-17");
  assert.ok(first.records.every((r) => r.type === "oiss.StoreLayout" || r.time.startsWith("2026-11-17")));
  const second = await readTexts(texts, { day: `${golden.store}|2026-11-18` });
  assert.equal(second.files!.date, "2026-11-18");
  assert.equal(second.records.filter((r) => r.type === "oiss.ZoneMetric").length, 5);
  assert.ok(second.notes.some((n) => /2 store days were loaded/.test(n)));
});

test("each record's problems against its schema and the spec's rules are kept by id, and nothing stops it loading", async () => {
  const { makeChecker } = await import("../src/recordCheck.ts");
  const repo = resolve(import.meta.dirname, "../..");
  const { readdirSync } = await import("node:fs");
  const schemas = Object.fromEntries(readdirSync(resolve(repo, "schemas")).filter((d) => /^v\d+\.\d+$/.test(d)).map((d) => [d.slice(1), Object.fromEntries(readdirSync(resolve(repo, "schemas", d)).filter((f) => f.endsWith(".schema.json")).map((f) => [f, JSON.parse(readFileSync(resolve(repo, "schemas", d, f), "utf8"))]))]));
  const check = makeChecker(schemas);
  const zm = golden.records.zoneMetrics.slice(0, 2).map((r) => structuredClone(r));
  zm[0]!.data.window = { start: zm[0]!.data.window.end, end: zm[0]!.data.window.start };
  delete (zm[1]!.data as Partial<typeof zm[1]["data"]>).location;
  const data = await readTexts([{ name: "store-layout.json", text: JSON.stringify(golden.records.storeLayout) }, { name: "zone-metrics.jsonl", text: jsonl(zm) }], { check });
  assert.deepEqual(data.issues.get(zm[0]!.id)!.map((p) => p.rule), ["window-order"]);
  assert.ok(data.issues.get(zm[1]!.id)!.some((p) => p.rule === "schema" && p.path === "data.location"));
  assert.equal(data.issues.has(golden.records.storeLayout.id), false);
  assert.equal(data.files!.records.zoneMetrics.length, 2, "both still load");
});

test("OISS 0.3 reference records load into their own lists, and Item and Price records stand in for an item master", async () => {
  const ex = (f: string) => ({ name: f, text: readFileSync(resolve(import.meta.dirname, "../../examples/valid", f), "utf8") });
  const data = await readTexts(["store-layout.json", "item.json", "price.json", "store-profile.json", "feed-status.json", "sales-summary.json", "inventory.json", "annotation.json"].map(ex));
  const r = data.files!.records;
  for (const k of ["itemRecords", "prices", "storeProfiles", "feedStatuses", "salesSummaries", "inventory", "annotations"] as const) assert.equal(r[k]?.length, 1, k);
  assert.ok(!data.unread.some((u) => u.reason === "unknown-type"), "every 0.3 type is one OISS defines");
  // The Item names the product and the Price in effect that week is a promotion, so the item is on promotion.
  const item = data.files!.itemMaster.items[0]!;
  assert.equal(item.name, "Demo Market Almond Milk");
  assert.equal(item.department, "dairy");
  assert.equal(item.promo, true);
  assert.ok(data.notes.some((n) => /Item record/.test(n)));
  // The day indexes them like any record, so the records agent can find them.
  const day = indexDay(data.files!);
  assert.ok(day.byId.has("profile-0001") && day.byId.has("inv-0001"));
});
