import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { runDay } from "@oiss/sim";
import { LOOK_AGAIN, SAMPLE_QUESTIONS, startTools, toolsFor } from "../src/assistant/agents.ts";
import { MAX_LOOKS, type Looker, type LookOutcome, type LookTarget } from "../src/assistant/look.ts";
import type { StepReply, StepRequest } from "../src/assistant/proxy.ts";
import { evidenceLookTargets } from "../src/assistant/recordTools.ts";
import { ask, citations } from "../src/assistant/run.ts";
import { COSMOS_MODEL, type SecondLookReply } from "../src/assistant/secondLookShared.ts";
import { shelfLookTargets } from "../src/assistant/tools.ts";
import { crossCheckOf } from "../src/crossCheck.ts";
import { indexDay, statusesAt, type IndexedDay } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import type { OissRecord, ShelfObservationData } from "../src/oiss.ts";
import { makeChecker, type SchemaSet } from "../src/recordCheck.ts";
import { lookAt, lookRecords, withSecondLooks } from "../src/secondLook.ts";

// Looks an agent asks for while it answers: the Availability agent's look_at_shelf in the demo, and the records
// agent's look_at_evidence in the Explorer. The vision model is faked; the server side is tested in secondLook.test.ts.
const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const files: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "browser", records: sim.records, itemMaster: sim.itemMaster };
const day = indexDay(files);
const T = 15 * 3600;

// The schemas, read as the record check test reads them (the page bundles them with Vite instead).
const repo = resolve(import.meta.dirname, "../..");
const schemas: SchemaSet = Object.fromEntries(
  readdirSync(resolve(repo, "schemas"))
    .filter((d) => /^v\d+\.\d+$/.test(d))
    .map((d) => [d.slice(1), Object.fromEntries(readdirSync(resolve(repo, "schemas", d)).filter((f) => f.endsWith(".schema.json")).map((f) => [f, JSON.parse(readFileSync(resolve(repo, "schemas", d, f), "utf8"))]))]),
);
const checkRecord = makeChecker(schemas);

/** A vision model that always says the same thing. */
const says = (status: SecondLookReply["status"]) => async (): Promise<SecondLookReply> => ({ model: COSMOS_MODEL, status, confidence: 0.8, reason: "About a quarter of the outline has units in it." });

/** A looker as the page's, but with a picture that is only a placeholder and a faked model. */
function fakeLooker(d: IndexedDay, status: SecondLookReply["status"], seen: LookTarget[][] = []): Looker {
  let seq = 0;
  return async (targets, at) => {
    seen.push(targets);
    return Promise.all(targets.map((target) => lookAt(d, target, at, ++seq, { image: "data:image/jpeg;base64,AA==" }, says(status))));
  };
}

/** A model that answers by citing the first look's record, after whatever tools the page ran first. */
function answering(sent: StepRequest[], cite: () => string) {
  return async (req: StepRequest): Promise<StepReply> => {
    sent.push(req);
    if (req.step === "route") return { message: { content: '{"agent":"availability"}' } };
    return { message: { content: `The milk isn't empty: a fresh look sees some left [${cite()}].` } };
  };
}

test("a question about whether a shelf is really empty starts with a look; the usual questions don't", () => {
  assert.ok(SAMPLE_QUESTIONS.includes("Are the empty shelves really empty?"));
  assert.deepEqual(startTools("availability", "Are the empty shelves really empty?").map((s) => s.name), ["shelf_gaps", "look_at_shelf"]);
  assert.deepEqual(startTools("records", "Do the shelf images back up the latest out-of-stocks?").map((s) => s.name), ["records_overview", "look_at_evidence"]);
  // A look takes up to a minute, so the questions that don't ask for one never wait for one.
  for (const q of SAMPLE_QUESTIONS.filter((q) => q !== "Are the empty shelves really empty?")) assert.doesNotMatch(q, LOOK_AGAIN, q);
  assert.doesNotMatch("What evidence backs the latest records?", LOOK_AGAIN);
  // Only the agents that read shelves can look; neither looks at people.
  assert.ok(toolsFor("availability").some((t) => t.function.name === "look_at_shelf"));
  assert.ok(toolsFor("records").some((t) => t.function.name === "look_at_evidence"));
  for (const agent of ["front_end", "loss_prevention", "price_and_label", "store_insights"] as const) assert.ok(!toolsFor(agent).some((t) => t.function.name.startsWith("look_at")), agent);
});

test("look_at_shelf looks at the top out-of-stock facings by default, or the facings named, each against its latest shelf read", () => {
  const top = shelfLookTargets(day, T, {});
  assert.equal(top.targets.length, MAX_LOOKS);
  for (const t of top.targets) {
    const read = day.byId.get(t.record!) as OissRecord<ShelfObservationData>;
    assert.equal(read.data.location.facing, t.facing);
    assert.equal(read.data.status, "out_of_stock");
  }
  const named = shelfLookTargets(day, T, { facings: [top.targets[0]!.facing, "Z99-X-S0-F00"] });
  assert.deepEqual(named.targets.map((t) => t.facing), [top.targets[0]!.facing]);
  assert.equal(named.refused[0]!.id, "Z99-X-S0-F00");
});

test("an agent's look is an Annotation on the read it checks, with its frame, both valid 0.3 records, and the read still stands", () => {
  const target = shelfLookTargets(day, T, {}).targets[0]!;
  const reply = { model: COSMOS_MODEL, status: "low_stock" as const, confidence: 0.8, reason: "A few units." };
  const look = lookRecords(day, { facing: target.facing, t: T, reply, seq: 4, lookedAgainAt: [target.record!], since: T - 600 });
  const a = look.annotation;
  assert.equal(a.id, "an-20261117-look-004");
  assert.equal(a.type, "oiss.Annotation");
  assert.equal(a.subject, target.record, "it is about the shelf read, not the facing");
  assert.deepEqual(a.data.about, [target.record]);
  assert.deepEqual(a.data.finding, { status: "low_stock" });
  assert.equal(a.data.agrees, false, "the read said out of stock");
  assert.deepEqual(a.data.evidence, [look.evidence!.id]);
  assert.ok(a.source.endsWith(":second-look"));
  assert.ok(crossCheckOf(a), "the cross-check goes into the record");
  assert.deepEqual(checkRecord(a), []);
  assert.deepEqual(checkRecord(look.evidence), []);
  // The facing keeps the status its own reads give it, so the next question still checks the same read.
  const after = indexDay(withSecondLooks(files, [look]));
  const i = day.facingById.get(target.facing)!;
  assert.equal(statusesAt(after, T)[i], "out_of_stock");
  assert.equal(shelfLookTargets(after, T, { facings: [target.facing] }).targets[0]!.record, target.record);
  assert.deepEqual(after.annotationsAbout.get(target.record!)!.map((x) => x.id), [a.id]);
  // Writing it any other way breaks the rule that it starts with its subject.
  assert.ok(checkRecord({ ...a, subject: target.facing }).some((p) => p.rule === "subject-matches-about"));
});

test("the agent's answer cites the look, which counts as a record the tools returned", async () => {
  const sent: StepRequest[] = [];
  const seen: LookTarget[][] = [];
  let first = "";
  const looker = fakeLooker(day, "low_stock", seen);
  const wrapped: Looker = async (targets, at) => {
    const out = await looker(targets, at);
    first = out.find((o): o is Extract<LookOutcome, { ok: true }> => o.ok)!.annotation.id;
    return out;
  };
  const a = await ask(day, T, "Are the empty shelves really empty?", answering(sent, () => first), undefined, undefined, undefined, undefined, { looker: wrapped });
  assert.equal(a.agent, "availability");
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.length, MAX_LOOKS);
  assert.deepEqual(a.models.vision, [COSMOS_MODEL]);
  assert.equal(a.looked?.length, MAX_LOOKS * 2, "each look adds its frame and its verdict");
  assert.deepEqual(citations(`[${first}]`), [first]);
  assert.deepEqual(a.cited, [first]);
  assert.deepEqual(a.unverified, []);
  // What the model read: every look disagrees with an out-of-stock read, and the tool says so in code.
  const result = JSON.parse(sent.find((r) => r.step === "agent")!.messages.find((m) => m.role === "tool" && m.content.includes("look"))!.content as string);
  assert.match(result.answer, /3 don't match the last shelf read/);
  assert.equal(result.facings[0].look.agreesWithShelfRead, false);
  assert.equal(result.facings[0].look.saw, "Low stock");
});

test("a question takes at most three looks, and a page with no looker still answers", async () => {
  const seen: LookTarget[][] = [];
  const facings = shelfLookTargets(day, T, { status: "both" }).targets.map((t) => t.facing);
  let calls = 0;
  const step = async (req: StepRequest): Promise<StepReply> => {
    if (req.step === "route") return { message: { content: '{"agent":"availability"}' } };
    calls++;
    if (calls === 1) return { message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "look_at_shelf", arguments: JSON.stringify({ facings }) } }] } };
    return { message: { content: "Done." } };
  };
  await ask(day, T, "Are the empty shelves really empty?", step, undefined, undefined, undefined, undefined, { looker: fakeLooker(day, "out_of_stock", seen) });
  assert.equal(seen.flat().length, MAX_LOOKS, "the three the question started with, and none after");

  const sent: StepRequest[] = [];
  const a = await ask(day, T, "Are the empty shelves really empty?", answering(sent, () => "an-20261117-look-001"));
  const result = JSON.parse(sent.find((r) => r.step === "agent")!.messages.find((m) => m.role === "tool" && m.content.includes("look"))!.content as string);
  assert.equal(result.answer, "No look could be taken.", "and each row says why");
  assert.match(result.facings[0].why, /isn't connected/);
  assert.equal(a.models.vision, undefined);
  assert.deepEqual(a.unverified, ["an-20261117-look-001"], "a look that wasn't taken can't be cited");
});

// The Explorer: records read from files, the same day as a producer would export it.
const imported = indexDay({ ...files, origin: "imported" });

test("look_at_evidence checks the latest out-of-stock and low-stock reads against the still images they cite, never a clip", () => {
  const { targets } = evidenceLookTargets(imported, T, {});
  assert.ok(targets.length > 0 && targets.length <= MAX_LOOKS);
  for (const t of targets) {
    const ev = imported.evidence.get(t.evidence!)!;
    const read = imported.byId.get(t.record!) as OissRecord<ShelfObservationData>;
    assert.match(ev.data.mediaType, /^image\//);
    assert.equal(ev.data.location.facing, t.facing);
    assert.ok(read.data.evidence!.includes(ev.id));
    assert.ok(["out_of_stock", "low_stock"].includes(read.data.status!));
  }
  // By a ShelfObservation's id, its image; by an Evidence id, that image and the read that cites it.
  const one = targets[0]!;
  assert.deepEqual(evidenceLookTargets(imported, T, { id: one.record }).targets, [one]);
  assert.equal(evidenceLookTargets(imported, T, { id: one.evidence }).targets[0]!.evidence, one.evidence);
  const clip = [...imported.evidence.values()].find((e) => e.data.mediaType.startsWith("video/"))!;
  assert.match(evidenceLookTargets(imported, 24 * 3600 - 1, { id: clip.id }).refused[0]!.reason, /clip/);
  assert.match(evidenceLookTargets(imported, T, { id: "zm-20261117-000001" }).refused[0]!.reason, /Evidence or ShelfObservation/);
});

test("a look at an image already in the records cites that image and makes no new frame", async () => {
  const target = evidenceLookTargets(imported, T, {}).targets[0]!;
  const o = await lookAt(imported, target, T, 1, { image: "data:image/jpeg;base64,AA==" }, says("in_stock"));
  if (!o.ok) throw new Error(o.error);
  assert.equal(o.evidence, undefined);
  assert.deepEqual(o.annotation.data.evidence, [target.evidence]);
  assert.equal(o.annotation.subject, target.record);
  assert.deepEqual(o.annotation.data.window, imported.evidence.get(target.evidence!)!.data.window, "it describes the moment the image shows");
  assert.deepEqual(checkRecord(o.annotation), []);
  // It doesn't go back and change what the facing read at the image's moment.
  const after = indexDay(withSecondLooks(imported.files, [{ day: "x", annotation: o.annotation }].map((l) => ({ ...l, day: `${files.store}|${files.date}|${files.seed}` }))));
  for (const s of [T - 3600, T]) assert.deepEqual(statusesAt(after, s), statusesAt(imported, s));

  const sent: StepRequest[] = [];
  const step = async (req: StepRequest): Promise<StepReply> => {
    sent.push(req);
    return { message: { content: "Checked." } };
  };
  const a = await ask(imported, T, "Do the shelf images back up the latest out-of-stocks?", step, undefined, undefined, undefined, undefined, { agent: "records", looker: fakeLooker(imported, "in_stock") });
  assert.deepEqual(a.tools.map((u) => u.name), ["records_overview", "look_at_evidence"]);
  const result = JSON.parse(sent.find((r) => r.step === "agent")!.messages.find((m) => m.role === "tool" && m.content.includes("look"))!.content as string);
  assert.equal(result.looks[0].look.agreesWithRecord, false);
  assert.equal(result.looks[0].evidence, target.evidence);
});
