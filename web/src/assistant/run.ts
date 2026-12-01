import { clock, type IndexedDay } from "../day.ts";
import { AGENTS, LIMITS, parseRoute, startTools, TOOLS, type AgentId } from "./agents.ts";
import { readStep, StepError, type ChatMessage, type SafetyCheck, type StepReply, type StepRequest, type ToolCall } from "./proxy.ts";
import { runForecast, type Forecaster } from "./forecast.ts";
import { MAX_LOOKS, type Looker } from "./look.ts";
import { evidenceLookTargets } from "./recordTools.ts";
import { idsIn, runTool, shelfLookTargets, type PeerStore, type Proposal, type ToolArgs, type ToolContext } from "./tools.ts";

/**
 * One question to the Store Operations Assistant, run in the page: the router picks an agent, the page
 * runs the agent's starting tools, and the model then calls more tools or answers. The tools read the
 * day at the playback time the question was asked; the model sees only what they return.
 */

/** One step of a question. onDraft hears the answer as the model writes it, when the step streams. */
export type Step = (req: StepRequest, onDraft?: (text: string) => void) => Promise<StepReply>;

export interface ToolUse {
  name: string;
  args: ToolArgs;
}

export interface Answer {
  question: string;
  /** Playback time the question was asked at. */
  t: number;
  agent: AgentId;
  /** Whether the router chose the agent, or the page did by keyword because the router couldn't. */
  /** How the agent was picked: by the router model, by keywords when the router failed, or chosen by the page. */
  routedBy: "model" | "keywords" | "chosen";
  text: string;
  tools: ToolUse[];
  /** Record ids the answer cites that the tools returned, and any it cites that they didn't. */
  cited: string[];
  unverified: string[];
  /** The models that routed the question and wrote the answer, and those that forecast stock or looked at a shelf if a tool used them. */
  models: { router?: string; agent?: string; forecast?: string; vision?: string[] };
  /** Record ids the looks added: each verdict, and each fresh frame. */
  looked?: string[];
  /** What the content safety model found in the question and the answer. */
  safety: { question?: SafetyCheck; answer?: SafetyCheck };
  /** Tasks the agent proposed, each waiting for the store manager's approval on the page. */
  proposals: Proposal[];
  /** Why the store's rules turned down each task the agent tried to propose. */
  turnedDown: string[];
}

/** A model's name as NVIDIA's catalog gives it: nvidia/nemotron-3-ultra-550b-a55b is Nemotron 3 Ultra. */
export function modelName(id?: string): string | undefined {
  if (!id) return undefined;
  const known: Record<string, string> = {
    "nvidia/nemotron-3-ultra-550b-a55b": "Nemotron 3 Ultra",
    "nvidia/nemotron-3-super-120b-a12b": "Nemotron 3 Super",
    "nvidia/nemotron-3-nano-30b-a3b": "Nemotron 3 Nano",
    "nvidia/nemotron-3.5-lightning-30b-a3b": "Nemotron 3.5 Lightning",
    "nvidia/nemotron-3.5-content-safety": "Nemotron 3.5 Content Safety",
    "nvidia/llama-3.1-nemotron-safety-guard-8b-v3": "Nemotron Safety Guard 8B",
    "nvidia/kumo-relational": "Kumo Relational",
  };
  return known[id] ?? id.replace(/^[^/]+\//, "");
}

export class AssistantError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Calls the server function. */
export const httpStep =
  (url = "/api/assistant"): Step =>
  async (req, onDraft) => {
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req) });
    } catch {
      throw new AssistantError("network", "Couldn't reach the assistant.");
    }
    return stepReply(res, onDraft);
  };

/** Reads a step's reply from the server, streamed or whole, as the page and the answer check both do. */
export async function stepReply(res: Response, onDraft?: (text: string) => void): Promise<StepReply> {
  try {
    return await readStep(res, onDraft);
  } catch (err) {
    if (err instanceof StepError) {
      if (err.status === 404 && err.code === "not_deployed") throw new AssistantError("not_deployed", "The assistant runs on the deployed site, not on the local dev server.");
      throw new AssistantError(err.code, err.message);
    }
    throw new AssistantError("network", "The assistant's answer was cut off.");
  }
}

/** The answer as the visitor sees it while the model is still writing it. */
export function draftText(raw: string): string {
  // A tag still being written, such as "<tool_", waits until it is whole.
  return dropProposalTalk(dropToolCitations(clean(raw.replace(/<think>[\s\S]*$/, "").replace(/<[\w/]*$/, ""))));
}

const MAX_TOOL_CHARS = 9000;

/** The follow-up turn for an agent that recommended shelf work in words but proposed none. */
export const PROPOSE_NUDGE =
  "If your answer recommends shelf work that no open task covers, call propose_task for each, at most three, the most important first. If it recommends none, reply none.";
const MAX_CALLS_PER_TURN = 4;

/** A tool result as the model reads it, cut short when it is long. */
function asText(result: unknown): string {
  const s = JSON.stringify(result);
  return s.length <= MAX_TOOL_CHARS ? s : `${s.slice(0, MAX_TOOL_CHARS)}… (cut short; ask for fewer rows)`;
}

function parseArgs(raw: string): ToolArgs {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** The model's answer without any reasoning it showed. */
export function clean(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
    .replace(/^[\s\S]*<\/think>/, "")
    // A tool call the model wrote as text is never part of the answer, even half written.
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/g, "")
    .trim();
}

/**
 * Takes tool names out of square brackets, so "[checkout_incidents]" doesn't show as if it were a
 * citation. A bracket that also holds record ids keeps them.
 */
export function dropToolCitations(text: string): string {
  return text.replace(/ ?\[([^\]\n]+)\](?!\()/g, (whole, inner: string) => {
    const parts = inner.split(/\s*[,;]\s*/);
    // "[front_end_status]" and "[front_end_status answer]" both name a tool, not a record.
    const kept = parts.filter((p) => !Object.hasOwn(TOOLS, p.trim().split(/\s+/)[0]!));
    if (kept.length === parts.length) return whole;
    return kept.length ? `${whole.startsWith(" ") ? " " : ""}[${kept.join(", ")}]` : "";
  });
}

/** A line that heads a list of proposals, such as "**Proposed tasks:**" or "I've proposed:". */
const PROPOSAL_HEADING = /^\W*(?:I(?:'ve| have)? )?(?:proposed|proposals?)\b[^.!?\n]{0,40}:\W*$/i;
/** A sentence that tells of the agent's own proposals. */
const PROPOSAL_SENTENCE = /\b(?:I(?:'ve| have)? (?:also )?proposed|I(?:'m| am) proposing|(?:has|have) been proposed|proposed (?:a |the |two |three )?(?:tasks?|replenish\w*|go-backs?|shelf[- ]tag)|(?:awaits?|waits? for|pending) (?:the store manager's |your |store manager )?approval)\b/i;

/**
 * Takes the agent's own account of its proposals out of the answer. The page lists what was actually
 * proposed, with Approve buttons, and what the store's rules turned down, so the answer's words can't
 * claim a proposal that never reached a card.
 */
export function dropProposalTalk(text: string): string {
  const out: string[] = [];
  let inList = false;
  for (const line of text.split("\n")) {
    const bullet = /^\s*(?:[-*•]|\d+[.)])\s/.test(line);
    if (PROPOSAL_HEADING.test(line.trim())) {
      inList = true;
      continue;
    }
    if (inList && (bullet || !line.trim())) {
      if (!line.trim()) inList = false;
      continue;
    }
    inList = false;
    if (!PROPOSAL_SENTENCE.test(line)) {
      out.push(line);
      continue;
    }
    if (bullet) continue;
    // Keep a paragraph's other sentences; drop only the ones about proposals.
    const kept = line.split(/(?<=[.!?])\s+(?=[A-Z*])/).filter((sentence) => !PROPOSAL_SENTENCE.test(sentence));
    if (kept.length) out.push(kept.join(" "));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Record ids cited in square brackets, such as [so-20261117-000123] or [so-…, task-…-v2]. */
export function citations(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\[([^\]\n]{3,200})\]/g)) for (const part of m[1]!.split(/[,;\s]+/)) if (/^[a-z]{2,4}(-[a-z]{2,4})?-\d{8}-(\d{6}|look-\d{3})(-v\d+)?$/.test(part)) out.add(part);
  return [...out];
}

/** Gets the other stores of the district, simulating them first if they aren't ready. */
export type LoadPeers = () => Promise<PeerStore[]>;

export async function ask(day: IndexedDay, t: number, question: string, step: Step, onProgress?: (note: string) => void, loadPeers?: LoadPeers, forecaster?: Forecaster, onDraft?: (text: string) => void, options: { agent?: AgentId; /** Takes the looks look_at_shelf and look_at_evidence ask for, and adds their records to the day. */ looker?: Looker } = {}): Promise<Answer> {
  const q = question.trim().slice(0, LIMITS.maxQuestionChars);
  let calls = 0;
  // Set below: by the page's choice, by the router, or by keywords.
  let agent!: AgentId;
  let routedBy: Answer["routedBy"] = "model";
  const models: Answer["models"] = {};
  const safety: Answer["safety"] = {};
  if (options.agent) {
    // The page chose the agent: the question is only screened, with no router.
    agent = options.agent;
    routedBy = "chosen";
    onProgress?.("Checking the question");
    try {
      calls++;
      safety.question = (await step({ step: "screen", question: q })).safety;
    } catch (err) {
      if (err instanceof AssistantError && ["not_configured", "not_deployed", "rate_limited", "model_unavailable", "blocked"].includes(err.code)) throw err;
    }
  } else onProgress?.("Checking the question and choosing an agent");
  if (!options.agent) try {
    calls++;
    const r = await step({ step: "route", question: q });
    agent = parseRoute(r.message.content ?? "", q);
    models.router = r.model;
    safety.question = r.safety;
  } catch (err) {
    // A missing key or function, a busy or retired model, or a question the safety check turned down stops
    // the question; anything else falls back to keywords.
    if (err instanceof AssistantError && ["not_configured", "not_deployed", "rate_limited", "model_unavailable", "blocked"].includes(err.code)) throw err;
    agent = parseRoute("", q);
    routedBy = "keywords";
  }

  const seen = new Set<string>();
  const tools: ToolUse[] = [];
  const proposals: Proposal[] = [];
  const turnedDown: string[] = [];
  const ctx: ToolContext = {};
  let looksTaken = 0;
  const looked: string[] = [];
  const run = async (name: string, args: ToolArgs) => {
    if ((name === "look_at_shelf" && agent !== "records") || (name === "look_at_evidence" && agent === "records")) {
      const { targets, refused } = name === "look_at_shelf" ? shelfLookTargets(day, t, args) : evidenceLookTargets(day, t, args);
      const now = targets.slice(0, Math.max(0, MAX_LOOKS - looksTaken));
      looksTaken += now.length;
      if (now.length) onProgress?.(`Looking at ${now.length === 1 ? "the shelf" : `${now.length} shelves`} again`);
      const outcomes = !now.length ? [] : options.looker ? await options.looker(now, t).catch((err) => now.map((target) => ({ target, ok: false as const, error: err instanceof Error ? err.message : String(err) }))) : now.map((target) => ({ target, ok: false as const, error: "Looking at a shelf isn't connected on this page." }));
      for (const o of outcomes) if (o.ok) {
        models.vision = [...new Set([...(models.vision ?? []), o.reply.model])];
        looked.push(o.observation.id, ...(o.evidence ? [o.evidence.id] : []));
      }
      ctx.looks = { outcomes, skipped: targets.slice(now.length), refused };
    }
    if (name === "compare_stores" && !ctx.peers && loadPeers) {
      onProgress?.("Gathering the other stores' records");
      ctx.peers = await loadPeers().catch(() => undefined);
    }
    if (name === "stock_forecast" && !ctx.forecast) {
      onProgress?.("Forecasting which shelves run out next");
      ctx.forecast = forecaster ? await runForecast(day, t, forecaster) : { state: "error", reason: "The forecast isn't connected on this page." };
      if (ctx.forecast.state === "ready") models.forecast = ctx.forecast.reply.model;
    }
    const result = runTool(day, t, agent, name, args, ctx);
    idsIn(result, seen);
    const p = (result as { decision?: string; proposal?: Proposal }).proposal;
    if (name === "propose_task" && p && !proposals.some((x) => x.kind === p.kind && x.facing === p.facing) && proposals.length < 3) proposals.push(p);
    // A store rule's "no" is worth showing; a facing id the model got wrong or a kind it can't propose is not.
    const no = (result as { decision?: string; reason?: string }).decision === "rejected" ? (result as { reason?: string }).reason : undefined;
    if (name === "propose_task" && no && !/^(There is no facing|This agent can propose only)/.test(no) && !turnedDown.includes(no)) turnedDown.push(no);
    tools.push({ name, args });
    return asText(result);
  };

  // The page runs the agent's starting tools itself, so the first model call already has the records.
  const start = startTools(agent, q);
  const startCalls: ToolCall[] = start.map((s, i) => ({ id: `start-${i + 1}`, type: "function", function: { name: s.name, arguments: JSON.stringify(s.args) } }));
  const messages: ChatMessage[] = [{ role: "user", content: q }, { role: "assistant", content: null, tool_calls: startCalls }];
  for (const [i, c] of startCalls.entries()) messages.push({ role: "tool", tool_call_id: c.id, content: await run(start[i]!.name, start[i]!.args) });

  const store = day.layout.store.name;
  const now = `${clock(t)} on ${day.files.date}`;
  onProgress?.(`Asking the ${AGENTS[agent].name.toLowerCase()}`);
  let text = "";
  // The last words the model wrote alongside a request for more tools, used if it never writes a full answer.
  let lastWords = "";
  while (calls < LIMITS.maxModelCalls) {
    calls++;
    const final = calls === LIMITS.maxModelCalls;
    let writing = false;
    const { message, model, safety: checked } = await step({ step: "agent", agent, store, now, messages, final }, (raw) => {
      const shown = draftText(raw);
      if (shown && !writing) {
        writing = true;
        onProgress?.("Writing the answer");
      }
      onDraft?.(shown);
    });
    models.agent = model ?? models.agent;
    if (checked) safety.answer = checked;
    const wanted = final ? [] : (message.tool_calls ?? []).slice(0, MAX_CALLS_PER_TURN);
    const words = dropToolCitations(clean(message.content ?? ""));
    if (!wanted.length) {
      text = words;
      break;
    }
    // An answer that comes with task proposals and nothing else is the answer: the proposals are made, and
    // the model isn't asked again, since it would only say the same thing or nothing.
    if (words && wanted.every((c) => c.function.name === "propose_task")) {
      for (const c of wanted) await run(c.function.name, parseArgs(c.function.arguments));
      text = words;
      break;
    }
    if (words) lastWords = words;
    // Words the model wrote before asking for more tools aren't the answer.
    onDraft?.("");
    messages.push({ role: "assistant", content: message.content ?? null, tool_calls: wanted });
    for (const c of wanted) {
      onProgress?.(`Reading ${c.function.name.replaceAll("_", " ")}`);
      messages.push({ role: "tool", tool_call_id: c.id, content: await run(c.function.name, parseArgs(c.function.arguments)) });
    }
  }
  // Models often write "I'd propose…" without calling the tool, so an agent that can propose but didn't
  // gets one more turn that may only propose. Its words are dropped; the answer stays as written.
  // The records agent proposes only when a record calls for it, so it isn't nudged.
  if (text && agent !== "records" && AGENTS[agent].tools.includes("propose_task") && !tools.some((u) => u.name === "propose_task") && calls < LIMITS.maxModelCalls) {
    calls++;
    onProgress?.("Checking for shelf work to propose");
    const nudge: ChatMessage[] = [...messages, { role: "assistant", content: text }, { role: "user", content: PROPOSE_NUDGE }];
    try {
      const { message } = await step({ step: "agent", agent, store, now, messages: nudge, final: false });
      for (const c of (message.tool_calls ?? []).filter((c) => c.function.name === "propose_task").slice(0, 3)) await run(c.function.name, parseArgs(c.function.arguments));
    } catch {
      // The answer is already in hand; a failed follow-up only means no proposals.
    }
  }
  text = dropProposalTalk(text) || dropProposalTalk(lastWords);
  if (!text) text = "I couldn't put an answer together from the records. Try asking a narrower question.";
  const cited = citations(text);
  return { question: q, t, agent, routedBy, text, tools, cited: cited.filter((id) => seen.has(id)), unverified: cited.filter((id) => !seen.has(id)), models, safety, proposals, turnedDown, ...(looked.length ? { looked } : {}) };
}
