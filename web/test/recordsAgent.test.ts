import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { runDay } from "@oiss/sim";
import { AGENT_IDS, AGENTS, agentPrompt, parseRoute, recordsPrompt, recordsQuestions, ROUTED_AGENT_IDS, routerPrompt, toolsFor } from "../src/assistant/agents.ts";
import { handleAssistant, validate, type StepReply, type StepRequest } from "../src/assistant/proxy.ts";
import { decideGenericTask, parseClock, runRecordTool, SPEC_TASK_KINDS } from "../src/assistant/recordTools.ts";
import { ask } from "../src/assistant/run.ts";
import { runTool, STORE_MANAGER, storeCard } from "../src/assistant/tools.ts";
import { indexDay, secondsOf } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import type { OissRecord, StoreLayoutData, TaskData } from "../src/oiss.ts";

// The Explorer's records agent, tested on the simulator's day and on that day reduced to what the schemas require.
const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const golden: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "imported", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster };
const day = indexDay(golden);
const T = 13 * 3600;

/** The day as a producer may write it: a StoreLayout with only store and zones, ZoneMetrics without a wait time. */
function bare(): ReturnType<typeof indexDay> {
  const layout = structuredClone(golden.records.storeLayout) as OissRecord<StoreLayoutData>;
  layout.data = { ...layout.data, fixtures: [], shelves: [], facings: [], cameras: [] };
  const zoneMetrics = golden.records.zoneMetrics.map((m) => {
    const c = structuredClone(m);
    delete (c.data.metrics as Record<string, unknown>).avgWaitSeconds;
    return c;
  });
  return indexDay({ ...golden, itemMaster: { store: golden.store, note: "", items: [] }, records: { storeLayout: layout, shelfObservations: [], zoneMetrics, shopperPaths: [], evidence: [], incidents: [], tasks: [] } });
}

test("the records agent knows OISS, not this store: no conventions in its prompt, and the router offers it for questions about the records", () => {
  const prompt = recordsPrompt("Store 42", "1:00 PM on 2026-11-17");
  assert.equal(agentPrompt("records", "Store 42", "1:00 PM on 2026-11-17"), prompt);
  // Nothing about this store or the demo's conventions: it names the kinds of thing it may not assume, never one of them.
  for (const word of [/grocery/i, /\bdairy\b/i, /robot/i, /shelf label|\bESL\b/i, /district/i, /front end/i, /\bminutes?\b/i]) assert.doesNotMatch(prompt, word);
  assert.match(prompt, /Assume nothing the records don't give/);
  assert.ok(AGENT_IDS.includes("records"), "the server accepts it");
  // The demo and the Explorer route to the same six agents.
  assert.deepEqual(ROUTED_AGENT_IDS, AGENT_IDS);
  assert.match(routerPrompt(), /- records: Questions about the records themselves/);
  assert.equal(parseRoute('{"agent":"records"}', "What records are there?"), "records");
  // Without the router, keywords still send questions about the records to it, and store work elsewhere.
  for (const q of ["What do these records cover?", "What are the store's hours, teams and rules?", "Do the shelf images back up the latest out-of-stocks?"]) assert.equal(parseRoute("", q), "records", q);
  for (const q of ["What should the grocery team replenish first right now?", "Where do our vendors disagree about a shelf?"]) assert.notEqual(parseRoute("", q), "records", q);
  // Its tools are its own; the demo's store-specific tools aren't among them.
  const names = toolsFor("records").map((t) => t.function.name);
  for (const demoOnly of ["shelf_gaps", "front_end_status", "compare_stores", "vendor_disagreements", "shelf_tag_issues", "stock_forecast", "find_item", "store_summary"]) assert.ok(!names.includes(demoOnly), demoOnly);
  const propose = toolsFor("records").find((t) => t.function.name === "propose_task")!.function;
  assert.deepEqual((propose.parameters.properties.kind as { enum: string[] }).enum, SPEC_TASK_KINDS);
  // The demo's agents still propose only the demo's three kinds (decideTask narrows them per agent).
  assert.deepEqual((toolsFor("availability").find((t) => t.function.name === "propose_task")!.function.parameters.properties.kind as { enum: string[] }).enum.sort(), ["fix_shelf_tag", "go_back", "replenish"]);
});

test("the suggested questions follow the record types loaded", () => {
  assert.deepEqual(recordsQuestions(new Set(["oiss.StoreLayout", "oiss.ZoneMetric"])), ["What do these records cover?", "How busy has each zone been?"]);
  const all = recordsQuestions(new Set(["oiss.StoreLayout", "oiss.ShelfObservation", "oiss.ZoneMetric", "oiss.ShopperPath", "oiss.Incident", "oiss.Evidence", "oiss.Task"]));
  assert.equal(all.length, 8);
  // Shelf images to check the shelf reads against only when both are loaded.
  assert.ok(all.includes("Do the shelf images back up the latest out-of-stocks?"));
  assert.ok(!recordsQuestions(new Set(["oiss.StoreLayout", "oiss.Evidence"])).includes("Do the shelf images back up the latest out-of-stocks?"));
});

test("the overview counts what has arrived, by type and source", () => {
  const o = runRecordTool(day, T, "records_overview", {}) as Record<string, any>;
  const arrived = day.stream.filter((r) => secondsOf(day, r.time) <= T);
  assert.equal(o.recordsArrived, arrived.length);
  assert.equal(o.recordsArrived + o.recordsLaterToday, day.stream.length);
  assert.equal(Object.values(o.byType as Record<string, number>).reduce((a, b) => a + b, 0), arrived.length);
  assert.equal(o.layout.zones.length, golden.records.storeLayout.data.zones.length);
  assert.ok(Object.keys(o.sources).length > 1);
});

test("find_records filters by type, location, field and time, newest first, and never shows a shopper's points", () => {
  const facing = golden.records.shelfObservations.find((r) => r.data.status === "out_of_stock")!.data.location.facing;
  const r = runRecordTool(day, 23 * 3600, "find_records", { type: "ShelfObservation", facing, limit: 25 }) as Record<string, any>;
  assert.ok(r.total > 0);
  for (const row of r.newestFirst) assert.equal(row.location.facing, facing);
  const times = r.newestFirst.map((x: { id: string }) => Date.parse(day.byId.get(x.id)!.time));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  const out = runRecordTool(day, T, "find_records", { type: "oiss.ShelfObservation", status: "out_of_stock", since: "12:00", until: "13:00" }) as Record<string, any>;
  for (const row of out.newestFirst) {
    assert.equal(row.status, "out_of_stock");
    const s = secondsOf(day, day.byId.get(row.id)!.time);
    assert.ok(s >= 12 * 3600 && s <= T);
  }
  const paths = runRecordTool(day, T, "find_records", { type: "ShopperPath", limit: 3 }) as Record<string, any>;
  for (const row of paths.newestFirst) assert.equal(row.points, undefined);
  assert.equal(parseClock("1:05 PM"), 13 * 3600 + 300);
  assert.equal(parseClock("13:05"), 13 * 3600 + 300);
  assert.equal(parseClock("noon"), undefined);
});

test("latest_state agrees with the store's own count of out-of-stock facings, and says how many were never read", () => {
  const s = runRecordTool(day, T, "latest_state", { of: "facing" }) as Record<string, any>;
  assert.equal(s.byStatus.out_of_stock ?? 0, storeCard(day, T).outOfStock);
  assert.equal(s.facingsRead + s.facingsNeverRead, golden.records.storeLayout.data.facings.length);
  const tasks = runRecordTool(day, T, "latest_state", { of: "task", status: "open" }) as Record<string, any>;
  for (const row of tasks.rows) assert.ok(["open", "assigned", "in_progress"].includes(row.state));
  const zones = runRecordTool(day, T, "latest_state", { of: "zone" }) as Record<string, any>;
  assert.ok(zones.rows.length > 0);
  assert.ok(Array.isArray(zones.zonesWithoutMetrics));
});

test("metric_series works out each metric the records give, and calls one they leave out not given", () => {
  const zone = golden.records.zoneMetrics.find((m) => m.data.metrics.avgWaitSeconds !== undefined)!.data.location.zone;
  const full = runRecordTool(day, T, "metric_series", { zone }) as Record<string, any>;
  assert.ok(full.stats.avgWaitSeconds.records > 0);
  assert.ok(full.stats.avgWaitSeconds.min <= full.stats.avgWaitSeconds.mean && full.stats.avgWaitSeconds.mean <= full.stats.avgWaitSeconds.max);
  const b = bare();
  const reduced = runRecordTool(b, T, "metric_series", { zone, metric: "avgWaitSeconds" }) as Record<string, any>;
  assert.equal(reduced.stats.avgWaitSeconds.records, 0);
  assert.match(reduced.stats.avgWaitSeconds.note, /not given/);
  assert.match((runRecordTool(b, T, "metric_series", {}) as { error: string }).error, /zone id/);
});

test("layout_lookup and task_history read the StoreLayout and a task's records", () => {
  const zone = golden.records.storeLayout.data.zones[0]!.id;
  const l = runRecordTool(day, T, "layout_lookup", { zone }) as Record<string, any>;
  assert.equal(l.zones[0].id, zone);
  for (const f of l.facings.shown) assert.equal(f.zone, zone);
  const item = golden.itemMaster.items[0]!;
  const found = runRecordTool(day, T, "layout_lookup", { query: item.name }) as Record<string, any>;
  assert.ok(found.facings.shown.some((f: { gtin: string }) => f.gtin === item.gtin));
  const task = golden.records.tasks!.find((r) => r.subject && golden.records.tasks!.filter((x) => x.subject === r.subject).length > 2)!;
  const h = runRecordTool(day, 23 * 3600, "task_history", { id: task.id }) as Record<string, any>;
  assert.equal(h.subject, task.subject);
  assert.ok(h.versions.length > 2);
});

test("on a day with only what the schemas require, every records tool answers, with nothing undefined", () => {
  const b = bare();
  const zone = b.files.records.storeLayout.data.zones[0]!.id;
  for (const [name, args] of [
    ["records_overview", {}],
    ["find_records", { type: "ZoneMetric" }],
    ["latest_state", { of: "facing" }],
    ["latest_state", { of: "zone" }],
    ["latest_state", { of: "task" }],
    ["metric_series", { zone }],
    ["layout_lookup", { zone }],
  ] as const) {
    const r = runTool(b, T, "records", name, args) as Record<string, unknown>;
    assert.equal(r.error, undefined, `${name}: ${r.error}`);
    assert.doesNotMatch(JSON.stringify(r), /undefined|NaN|null/, name);
  }
  // No facings were read, and the agent is told that's unknown, not in stock.
  const f = runTool(b, T, "records", "latest_state", { of: "facing" }) as Record<string, any>;
  assert.equal(f.facingsRead, 0);
  assert.match(f.note, /unknown, not in stock/);
});

test("a generic proposal needs a spec kind, a place in the layout and a record that has arrived, and none already open", () => {
  const obs = golden.records.shelfObservations.find((r) => r.data.status === "out_of_stock" && secondsOf(day, r.time) <= T)!;
  const facing = obs.data.location.facing;
  const ok = decideGenericTask(day, T, { kind: "recover", facing, basedOn: obs.id });
  assert.equal(ok.decision, "proposed");
  if (ok.decision === "proposed") {
    assert.equal(ok.proposal.kind, "recover");
    assert.equal(ok.proposal.location?.facing, facing);
    assert.ok(ok.proposal.location?.zone && ok.proposal.location?.fixture && ok.proposal.location?.shelf, "the facing's place is filled in");
    assert.equal(ok.proposal.team, "", "no team: the records don't say who would do it");
    assert.match(ok.proposal.title, /^Recover /);
  }
  const zone = golden.records.storeLayout.data.zones[0]!.id;
  assert.equal(decideGenericTask(day, T, { kind: "cleanup", zone, basedOn: obs.id }).decision, "proposed");
  const no = (a: Record<string, unknown>) => {
    const d = decideGenericTask(day, T, a);
    assert.equal(d.decision, "rejected", JSON.stringify(a));
    return d.decision === "rejected" ? d.reason : "";
  };
  assert.match(no({ kind: "restock", facing, basedOn: obs.id }), /must be one the spec lists/);
  assert.match(no({ kind: "recover", facing: "NOPE", basedOn: obs.id }), /no facing NOPE/);
  assert.match(no({ kind: "recover", basedOn: obs.id }), /Give the facing, fixture or zone/);
  const later = golden.records.shelfObservations.find((r) => secondsOf(day, r.time) > T)!;
  assert.match(no({ kind: "recover", facing, basedOn: later.id }), /arrived by 1:00 PM/);
  assert.match(no({ kind: "recover", facing, basedOn: golden.records.storeLayout.id }), /arrived/);
  // An open task of the same kind at the same place turns it down.
  // A task whose latest record by 1 PM leaves it open, at a facing.
  const latest = new Map<string, OissRecord<TaskData>>();
  for (const r of golden.records.tasks!) if (secondsOf(day, r.time) <= T) latest.set(r.subject!, r);
  const open = [...latest.values()].find((r) => ["open", "assigned", "in_progress"].includes(r.data.state) && r.data.location.facing)!;
  assert.match(no({ kind: open.data.kind, facing: open.data.location.facing, basedOn: obs.id }), /is already (open|assigned|in progress)/);
});

test("the server screens a question for an agent asked directly, with no router", async () => {
  assert.deepEqual(validate({ step: "screen", question: "What do these records cover?" }), { step: "screen", question: "What do these records cover?" });
  assert.equal(typeof validate({ step: "screen", question: "" }), "string");
  assert.deepEqual((validate({ step: "agent", agent: "records", store: "S", now: "1:00 PM", messages: [{ role: "user", content: "hi" }] }) as StepRequest).step, "agent");
  const models: string[] = [];
  const fetchSafe = (async (_u: string, init: RequestInit) => {
    models.push(JSON.parse(String(init.body)).model);
    return new Response(JSON.stringify({ choices: [{ message: { content: "User Safety: safe" } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const post = (body: unknown) => new Request("https://demo.example/api/assistant", { method: "POST", headers: { "content-type": "application/json", host: "demo.example", "x-nf-client-connection-ip": "10.9.9.9" }, body: JSON.stringify(body) });
  const res = await handleAssistant(post({ step: "screen", question: "What do these records cover?" }), { key: "k", fetch: fetchSafe });
  assert.equal(res.status, 200);
  const reply = (await res.json()) as StepReply;
  assert.equal(reply.message.content, null);
  assert.equal(reply.safety?.verdict, "safe");
  assert.equal(models.length, 1, "only the safety model");
  const unsafe = (async () => new Response(JSON.stringify({ choices: [{ message: { content: "User Safety: unsafe\nSafety Categories: Violence" } }] }), { status: 200 })) as unknown as typeof fetch;
  assert.equal((await handleAssistant(post({ step: "screen", question: "x" }), { key: "k", fetch: unsafe })).status, 422);
});

test("asked directly, the records agent gets a screened question, its overview first, and no routing", async () => {
  const steps: StepRequest[] = [];
  const step = async (req: StepRequest): Promise<StepReply> => {
    steps.push(req);
    if (req.step === "screen") return { message: { content: null }, safety: { checked: "question", verdict: "safe" } };
    return { message: { content: "The records cover the store's day [" + golden.records.zoneMetrics[0]!.id + "]." } };
  };
  const a = await ask(day, T, "What do these records cover?", step, undefined, undefined, undefined, undefined, { agent: "records" });
  assert.deepEqual(steps.map((s) => s.step), ["screen", "agent"]);
  assert.equal(a.agent, "records");
  assert.equal(a.routedBy, "chosen");
  assert.deepEqual(a.tools.map((u) => u.name), ["records_overview"]);
  const agentStep = steps[1] as Extract<StepRequest, { step: "agent" }>;
  assert.equal(agentStep.agent, "records");
  assert.equal(AGENTS.records.start[0]!.name, "records_overview");
});

test("approving a generic proposal adds a Task at its place, and the same one is then turned down", async () => {
  const { approveInExplorer, EXPLORER_CREATOR } = await import("../src/explorerApprove.ts");
  const obs = golden.records.shelfObservations.find((r) => r.data.status === "low_stock" && secondsOf(day, r.time) <= T)!;
  const fixture = golden.records.storeLayout.data.shelves.find((s) => s.id === obs.data.location.shelf)!.fixture;
  const d = decideGenericTask(day, T, { kind: "recover", fixture, basedOn: obs.id });
  assert.equal(d.decision, "proposed");
  const { record, result } = approveInExplorer(day, T, d.decision === "proposed" ? d.proposal : (undefined as never));
  assert.equal(result.state, "approved");
  const task = record as OissRecord<TaskData>;
  assert.equal(task.data.createdBy, EXPLORER_CREATOR);
  assert.deepEqual(task.data.location, { zone: golden.records.storeLayout.data.fixtures.find((f) => f.id === fixture)!.zone, fixture });
  assert.equal(task.data.assignedTo, undefined);
  assert.equal(task.data.approval?.approvedBy, STORE_MANAGER);
  assert.equal(task.data.approval?.approvedAt, task.time);
  // Only fields the Task schema defines, its required ones included (shared fields come from the common schema).
  const schema = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../schemas/v0.3/task.schema.json"), "utf8")) as { properties: Record<string, unknown>; required: string[] };
  for (const k of schema.required) assert.ok(k in task.data, `required ${k}`);
  for (const k of Object.keys(task.data)) assert.ok(k in schema.properties || ["window", "location", "confidence", "provenance", "evidence", "extensions"].includes(k), `${k} is a Task field`);
  const after = indexDay({ ...golden, records: { ...golden.records, tasks: [...golden.records.tasks!, task] } });
  const again = approveInExplorer(after, T + 60, d.decision === "proposed" ? d.proposal : (undefined as never));
  assert.equal(again.result.state, "rejected");
  assert.equal(again.record, undefined);
});
