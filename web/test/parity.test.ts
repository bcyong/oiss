import assert from "node:assert/strict";
import { test } from "node:test";
import { runDay } from "@oiss/sim";
import { AGENTS, parseRoute, SAMPLE_QUESTIONS, type AgentId } from "../src/assistant/agents.ts";
import type { StepReply, StepRequest, ToolCall } from "../src/assistant/proxy.ts";
import { ask } from "../src/assistant/run.ts";
import { decideTask, type Proposal } from "../src/assistant/tools.ts";
import { indexDay, type IndexedDay } from "../src/day.ts";
import { fromDayFiles, readTexts } from "../src/explorerLoad.ts";
import type { DayFiles } from "../src/load.ts";
import { allRecords, RECORD_LISTS } from "../src/oiss.ts";
import { withSecondLooks } from "../src/secondLook.ts";
import { approveProposal, simulated, suggestedQuestions } from "../src/storeActions.ts";

/**
 * The demo and the Explorer run one Store Operations Assistant. On the golden day they must agree on everything
 * that doesn't come from the model: the questions they suggest, the agent each question goes to, every tool an
 * agent can call and what it returns, and what approving a task does. A copy of the same day loaded from files
 * must give the same tool results too, since the agents read only records.
 */
const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const files: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "golden", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster as unknown as DayFiles["itemMaster"], vendorFeeds: { mockLpAlerts: sim.vendorExports.mockLpAlerts } };

// Each page's day, built the way the page builds it.
const demo = indexDay(withSecondLooks(files, []));
const explorer = indexDay(fromDayFiles(files).files!);
const loaded = await (async () => {
  const jsonl = (rs: unknown[]) => rs.map((r) => JSON.stringify(r)).join("\n");
  const r = files.records;
  const texts = [{ name: "store-layout.json", text: JSON.stringify(r.storeLayout) }, ...Object.values(RECORD_LISTS).map((k) => ({ name: `${k}.jsonl`, text: jsonl((r[k] ?? []) as unknown[]) }))];
  return indexDay((await readTexts(texts)).files!);
})();

const TIMES = [9, 13, 18].map((h) => h * 3600);
const ACTIONS = new Set(["propose_task", "look_at_shelf", "look_at_evidence"]);

/** A model that sends the question to the agent the keywords pick, calls every read tool that agent has, then answers. */
function everyTool(sent: StepRequest[]) {
  let pending: ToolCall[] = [];
  return async (req: StepRequest): Promise<StepReply> => {
    sent.push(req);
    if (req.step === "route") return { message: { content: JSON.stringify({ agent: parseRoute("", req.question) }) } };
    if (req.step !== "agent") return { message: { content: "" } };
    if (!pending.length && req.messages.filter((m) => m.role === "tool").length <= 2) {
      const tools = AGENTS[req.agent].tools.filter((n) => !ACTIONS.has(n));
      pending = tools.map((name, i) => ({ id: `c${i}`, type: "function", function: { name, arguments: JSON.stringify(name === "find_item" ? { query: "milk" } : name === "store_reference" ? { of: "store" } : name === "latest_state" ? { of: "facing" } : name === "metric_series" ? { zone: "front-end" } : name === "find_records" ? { type: "Task" } : {}) } }));
    }
    const now = pending.splice(0, 4);
    return now.length ? { message: { content: null, tool_calls: now } } : { message: { content: "Done." } };
  };
}

/** What the agents saw for each question: the agent, and every tool call with its result. */
async function transcript(day: IndexedDay, questions: string[]) {
  const out: { question: string; t: number; agent: AgentId; tools: { name: string; args: string; result: string }[] }[] = [];
  for (const t of TIMES)
    for (const question of questions) {
      const sent: StepRequest[] = [];
      const a = await ask(day, t, question, everyTool(sent));
      const last = sent.filter((r) => r.step === "agent").at(-1)!;
      const calls = new Map(last.messages.flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []) : [])).map((c) => [c.id, c]));
      out.push({ question, t, agent: a.agent, tools: last.messages.flatMap((m) => (m.role === "tool" ? [{ name: calls.get(m.tool_call_id)!.function.name, args: calls.get(m.tool_call_id)!.function.arguments, result: m.content }] : [])) });
    }
  return out;
}

const questions = suggestedQuestions(demo);

test("both pages suggest the same questions on the golden day, the demo's own among them", () => {
  assert.deepEqual(suggestedQuestions(explorer), questions);
  for (const q of SAMPLE_QUESTIONS) assert.ok(questions.includes(q), q);
  assert.ok(questions.includes("What are the store's hours, teams and rules?"));
});

test("both pages hold the same records and treat the golden day as simulated", () => {
  assert.deepEqual(allRecords(explorer.files.records).map((r) => r.id), allRecords(demo.files.records).map((r) => r.id));
  assert.ok(simulated(demo) && simulated(explorer));
  assert.ok(!simulated(loaded));
});

test("every question goes to the same agent and every tool returns the same in the demo and the Explorer", async () => {
  const a = await transcript(demo, questions);
  const b = await transcript(explorer, questions);
  assert.equal(a.length, questions.length * TIMES.length);
  // Every agent is exercised, and each one called each of its read tools.
  assert.deepEqual(new Set(a.map((x) => x.agent)), new Set(Object.keys(AGENTS)));
  for (const x of a) assert.ok(x.tools.length >= AGENTS[x.agent].tools.filter((n) => !ACTIONS.has(n)).length, `${x.question}: ${x.tools.map((u) => u.name)}`);
  assert.deepEqual(b, a);
});

test("the same day loaded from files gives the same tool results, since the agents read only records", async () => {
  // Comparing stores needs the district, which only a simulated day has; everything else comes from the records.
  const sameWithout = (x: Awaited<ReturnType<typeof transcript>>) => x.map((q) => ({ ...q, tools: q.tools.filter((u) => u.name !== "compare_stores") }));
  const fromFiles = await transcript(loaded, questions);
  const golden = await transcript(demo, questions);
  for (const [i, q] of golden.entries())
    for (const [j, u] of sameWithout([q])[0]!.tools.entries()) assert.deepEqual(sameWithout([fromFiles[i]!])[0]!.tools[j], u, `${q.question} at ${q.t / 3600}:00, ${u.name}`);
});

test("approving a task does the same in both pages: the simulated store raises it and plays the day again", async () => {
  const t = 15 * 3600;
  // A facing the store's rules would let the agent restock now.
  const facing = demo.facings.map((v) => v.facing.id).find((f) => decideTask(demo, t, "replenish", f).decision === "proposed")!;
  assert.ok(facing);
  const proposal = (day: IndexedDay): Proposal => ({ kind: "replenish", facing, title: "x", assignedTo: "", team: "", basedOn: day.facings[day.facingById.get(facing)!]!.statusObs[0]!.id });
  const calls: unknown[][] = [];
  const simulate = async (...args: unknown[]) => {
    calls.push(args);
    return files;
  };
  const r1 = await approveProposal(demo, t, proposal(demo), simulate);
  const r2 = await approveProposal(explorer, t, proposal(explorer), simulate);
  assert.deepEqual(r2.result, r1.result);
  assert.deepEqual(calls[1], calls[0]);
  // Loaded from files, there is no simulator: the Task record is added instead.
  assert.equal(calls.length, 2);
  const r3 = await approveProposal(loaded, t, proposal(loaded), simulate);
  assert.equal(calls.length, 2, "nothing is played again");
  assert.equal(r3.record?.type, "oiss.Task");
});
