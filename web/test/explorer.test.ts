import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { runDay } from "@oiss/sim";
import { runTool } from "../src/assistant/tools.ts";
import { ASSISTANT_CREATOR, decideTask } from "../src/assistant/tools.ts";
import { indexDay, secondsOf } from "../src/day.ts";
import { approveInExplorer } from "../src/explorerApprove.ts";
import { fromDayFiles, parseValues, readTexts, type LoadedText } from "../src/explorerLoad.ts";
import type { DayFiles } from "../src/load.ts";
import type { AnyRecord } from "../src/oiss.ts";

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
  assert.ok(data.notes.some((n) => /mock-vendor-a-shelf-scans\.ndjson: isn't OISS records/.test(n)));
  assert.ok(data.problems.some((p) => /again\.jsonl: 1 record was already loaded/.test(p)));
  assert.ok(data.files, "a StoreLayout makes a day");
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
    { name: "item-master.json", text: JSON.stringify(golden.itemMaster) },
  ];
  const read = await readTexts(texts);
  const sample = fromDayFiles(golden);
  assert.deepEqual(read.problems, []);
  assert.deepEqual(read.records.map((x) => x.id), sample.records.map((x) => x.id));
  assert.equal(read.files!.itemMaster.items.length, golden.itemMaster.items.length);
  assert.equal(indexDay(read.files!).facings.length, indexDay(golden).facings.length);
});

/** Only the fields a version's schema defines may appear, so the Explorer's Task is a valid one. */
const schema = (file: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, `../../schemas/v0.2/${file}`), "utf8")) as { properties: Record<string, unknown>; required: string[] };

test("approving a proposal in the Explorer adds the Task record the store's task system would raise", async () => {
  const files: DayFiles = { ...golden, origin: "imported" };
  const day = indexDay(files);
  // A facing the robot reads out of stock at 1 PM with no task open for it.
  const t = 13 * 3600;
  const gap = day.facings.find((v) => decideTask(day, t, "replenish", v.facing.id).decision === "proposed")!;
  const d = decideTask(day, t, "replenish", gap.facing.id);
  assert.equal(d.decision, "proposed");
  const { record, result } = approveInExplorer(day, t, d.decision === "proposed" ? d.proposal : (undefined as never));
  assert.equal(result.state, "approved");
  assert.ok(record);
  assert.equal(record.type, "oiss.Task");
  assert.equal(record.data.state, "open");
  assert.equal(record.data.kind, "replenish");
  assert.equal(record.data.createdBy, ASSISTANT_CREATOR);
  assert.equal(record.data.location.facing, gap.facing.id);
  assert.equal(secondsOf(day, record.time), t);
  assert.ok(day.byId.has(record.data.basedOn![0]!), "it is based on a record that is there");
  const task = schema("task.schema.json");
  for (const k of task.required) assert.ok(k in record.data, `required ${k}`);
  // Fields every record type shares come from the common schema, as in the second look's test.
  const COMMON = ["window", "location", "confidence", "provenance", "evidence", "extensions"];
  for (const k of Object.keys(record.data)) assert.ok(k in task.properties || COMMON.includes(k), `${k} is a Task field`);

  // Added to the records, it is the open task the next proposal for that facing meets.
  const next: DayFiles = { ...files, records: { ...files.records, tasks: [...(files.records.tasks ?? []), record] } };
  const after = indexDay(next);
  const again = decideTask(after, t + 60, "replenish", gap.facing.id);
  assert.equal(again.decision, "rejected");
  assert.match(again.decision === "rejected" ? again.reason : "", /already open/);
  // Its id is new, and a second approval elsewhere gets the next one.
  const other = after.facings.find((v) => v.facing.id !== gap.facing.id && decideTask(after, t, "replenish", v.facing.id).decision === "proposed")!;
  const p2 = decideTask(after, t, "replenish", other.facing.id);
  const second = approveInExplorer(after, t, p2.decision === "proposed" ? p2.proposal : (undefined as never)).record!;
  assert.notEqual(second.id, record.id);
  assert.ok(!golden.records.tasks!.some((r: AnyRecord) => r.id === second.id || r.id === record.id));
});

test("a proposal the records no longer support is turned down, and nothing is added", () => {
  const day = indexDay({ ...golden, origin: "imported" });
  const t = 13 * 3600;
  const stocked = day.facings.find((v) => decideTask(day, t, "replenish", v.facing.id).decision === "rejected" && !/closed/.test((decideTask(day, t, "replenish", v.facing.id) as { reason: string }).reason))!;
  const { record, result } = approveInExplorer(day, t, { kind: "replenish", facing: stocked.facing.id, title: "x", assignedTo: "team:grocery", team: "Grocery team", basedOn: "x" });
  assert.equal(result.state, "rejected");
  assert.equal(record, undefined);
});
