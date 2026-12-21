import { AGENT_IDS, agentPrompt, LIMITS, routerPrompt, toolsFor, type AgentId } from "./agents.ts";

/**
 * The server side of the assistant: a thin proxy to the NVIDIA-hosted model that keeps the key on the
 * server. It builds every model request itself from the agent definitions, so a visitor can send only a
 * question and the assistant's own tool turns, never a prompt or a tool of their own. The page runs the
 * tools; the server never sees the store's records.
 *
 * Like NVIDIA's Multi-Agent Intelligent Warehouse blueprint, it picks a model for each step: a small, fast
 * Nemotron routes the question and the large one answers it. A content safety model screens the question
 * before routing and the answer before it goes back.
 */

export interface ProxyEnv {
  key?: string;
  /** The model that answers. */
  model?: string;
  /** The model that routes each question to an agent. */
  routerModel?: string;
  /** The content safety model. "off" turns the safety check off. */
  safetyModel?: string;
  /** For tests. */
  fetch?: typeof fetch;
  now?: () => number;
  timing?: Partial<Timing>;
  /** The visitor's address, when the platform gives it apart from the headers. */
  ip?: string;
}

export const NVIDIA_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
export const DEFAULT_MODEL = "nvidia/nemotron-3-ultra-550b-a55b";
/** Tried once when the chosen model is gone (NVIDIA answers 404 or 410 for a retired model). */
export const FALLBACK_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";
/** Routing is a one-word choice, so the small, fast Nemotron makes it. */
export const ROUTER_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";
/** Screens each question and answer. The 8B guard model is tried once if this one is gone. */
export const SAFETY_MODEL = "nvidia/nemotron-3.5-content-safety";
export const SAFETY_FALLBACK_MODEL = "nvidia/llama-3.1-nemotron-safety-guard-8b-v3";

/**
 * How long each part of a step may take. All of these are the site's own limits. The assistant runs as a
 * Netlify Edge Function, which has to send its response headers within 40 seconds but may then keep
 * streaming. So the routing step, which answers in one piece, keeps well inside 40 seconds, and the agent's
 * step streams: its headers go out at once and the model's words follow as it writes them.
 */
export interface Timing {
  /** The routing model's call. */
  routeMs: number;
  /** Each safety model call. */
  safetyMs: number;
  /** The answering model's first words. Past this, the small, fast model answers the step instead. */
  firstTokenMs: number;
  /** The longest pause between the answering model's words once it has started. */
  idleMs: number;
  /** The answering model's whole answer. */
  answerTotalMs: number;
  /** How often a waiting stream sends a keep-alive line. */
  keepAliveMs: number;
}
export const TIMING: Timing = { routeMs: 30_000, safetyMs: 10_000, firstTokenMs: 60_000, idleMs: 30_000, answerTotalMs: 180_000, keepAliveMs: 10_000 };

export type StepRequest =
  | { step: "route"; question: string }
  /** Only the safety check of the question, for an agent asked directly (the Explorer's records agent). */
  | { step: "screen"; question: string }
  | { step: "agent"; agent: AgentId; store: string; now: string; messages: ChatMessage[]; final?: boolean };

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type SafetyVerdict = "safe" | "unsafe" | "unchecked";

export interface SafetyCheck {
  /** What was checked: the visitor's question, or the assistant's answer to it. */
  checked: "question" | "answer";
  verdict: SafetyVerdict;
  model?: string;
  categories?: string[];
}

export interface StepReply {
  message: { content: string | null; tool_calls?: ToolCall[] };
  /** The model that wrote this step. */
  model?: string;
  safety?: SafetyCheck;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (status: number, code: string, error: string) => json(status, { code, error });

// Best effort: one function instance keeps its own counts and forgets them when it stops. The durable
// per-visitor limit and the daily spending cap are M5 server work.
const WINDOW_MS = 10 * 60 * 1000;
const PER_WINDOW = 60;
const hits = new Map<string, number[]>();
export function rateLimited(ip: string, now: number): boolean {
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= PER_WINDOW) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

/** Text that goes into a system prompt: a store name or a time, never instructions. */
const plain = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max && /^[\p{L}\p{N} ,.:'#&()-]+$/u.test(v);

/** Checks a step request, or says what is wrong with it. */
export function validate(body: unknown): StepRequest | string {
  if (!body || typeof body !== "object") return "Send a JSON object.";
  const b = body as Record<string, unknown>;
  if (b.step === "route" || b.step === "screen") {
    if (typeof b.question !== "string" || !b.question.trim() || b.question.length > LIMITS.maxQuestionChars) return `Ask a question of at most ${LIMITS.maxQuestionChars} characters.`;
    return { step: b.step, question: b.question };
  }
  if (b.step !== "agent") return "Unknown step.";
  if (!(AGENT_IDS as unknown[]).includes(b.agent)) return "Unknown agent.";
  const agent = b.agent as AgentId;
  if (!plain(b.store, 80) || !plain(b.now, 40)) return "Give the store's name and the time as plain text.";
  if (!Array.isArray(b.messages) || b.messages.length < 1 || b.messages.length > LIMITS.maxMessages) return `Send 1 to ${LIMITS.maxMessages} messages.`;
  const allowed = new Set(toolsFor(agent).map((t) => t.function.name));
  let chars = 0;
  const messages: ChatMessage[] = [];
  for (const m of b.messages as Record<string, unknown>[]) {
    if (!m || typeof m !== "object") return "Each message must be an object.";
    if (m.role === "user") {
      if (typeof m.content !== "string" || m.content.length > LIMITS.maxQuestionChars) return `A question can be at most ${LIMITS.maxQuestionChars} characters.`;
      chars += m.content.length;
      messages.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      if (m.content !== null && m.content !== undefined && typeof m.content !== "string") return "An assistant message's content must be text.";
      const calls: ToolCall[] = [];
      if (m.tool_calls !== undefined) {
        if (!Array.isArray(m.tool_calls) || m.tool_calls.length > 6) return "Too many tool calls in one message.";
        for (const c of m.tool_calls as Record<string, unknown>[]) {
          const f = c?.function as Record<string, unknown> | undefined;
          if (typeof c?.id !== "string" || c.id.length > 64 || !f || typeof f.name !== "string" || !allowed.has(f.name as never) || typeof f.arguments !== "string") return "A tool call names a tool this agent doesn't have.";
          chars += f.arguments.length;
          calls.push({ id: c.id, type: "function", function: { name: f.name, arguments: f.arguments } });
        }
      }
      const content = (m.content as string | null | undefined) ?? null;
      chars += content?.length ?? 0;
      messages.push(calls.length ? { role: "assistant", content, tool_calls: calls } : { role: "assistant", content });
    } else if (m.role === "tool") {
      if (typeof m.tool_call_id !== "string" || typeof m.content !== "string") return "A tool result needs its call id and text.";
      chars += m.content.length;
      messages.push({ role: "tool", tool_call_id: m.tool_call_id, content: m.content });
    } else return "Messages may come only from the visitor, the assistant or its tools.";
  }
  if (chars > LIMITS.maxChars) return "The conversation is too long.";
  if (messages[0]!.role !== "user") return "Start with the visitor's question.";
  return { step: "agent", agent, store: b.store as string, now: b.now as string, messages, final: b.final === true };
}

/** The request to the model for one step. */
export function modelRequest(req: StepRequest, model: string): Record<string, unknown> {
  const common = { model, temperature: 0.2, top_p: 0.9, stream: false, chat_template_kwargs: { enable_thinking: false } };
  if (req.step === "screen") throw new Error("A screen step asks no model but the safety model.");
  if (req.step === "route") {
    return { ...common, max_tokens: 40, messages: [{ role: "system", content: routerPrompt() }, { role: "user", content: req.question }] };
  }
  const base = { ...common, max_tokens: LIMITS.maxTokens, messages: [{ role: "system", content: agentPrompt(req.agent, req.store, req.now) }, ...req.messages] };
  return req.final ? base : { ...base, tools: toolsFor(req.agent), tool_choice: "auto" };
}

/** The content safety model's request: the question, and the answer when there is one. */
export function safetyRequest(model: string, question: string, answer?: string): Record<string, unknown> {
  return {
    model,
    max_tokens: 60,
    temperature: 0.01,
    top_p: 0.95,
    stream: false,
    chat_template_kwargs: { request_categories: "/categories" },
    messages: [{ role: "user", content: question }, ...(answer !== undefined ? [{ role: "assistant", content: answer }] : [])],
  };
}

/**
 * Reads the safety model's verdict. Nemotron 3.5 Content Safety answers in lines ("User Safety: unsafe");
 * the 8B guard model answers in JSON with the same names. Anything else counts as not checked.
 */
export function parseSafety(text: string, checked: SafetyCheck["checked"]): Pick<SafetyCheck, "verdict" | "categories"> {
  const field = (name: string) => new RegExp(`"?${name}"?\\s*:\\s*"?([^"\\n,}]+(?:,[^"\\n}]+)*)`, "i").exec(text)?.[1]?.trim();
  const user = field("User Safety")?.toLowerCase();
  const response = field("Response Safety")?.toLowerCase();
  const verdictOf = (v?: string): SafetyVerdict | undefined => (v?.startsWith("unsafe") ? "unsafe" : v?.startsWith("safe") ? "safe" : undefined);
  const verdict = checked === "answer" ? verdictOf(response) : verdictOf(user);
  if (!verdict) return { verdict: "unchecked" };
  const categories = field("Safety Categories")
    ?.split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  return verdict === "unsafe" && categories?.length ? { verdict, categories } : { verdict };
}

export const BLOCKED_ANSWER = "I can't share that answer: the safety check turned it down. Ask about the store's stock, shelf tags, lines or checkout exceptions.";

/** Handles POST /api/assistant. */
export async function handleAssistant(request: Request, env: ProxyEnv): Promise<Response> {
  if (request.method !== "POST") return fail(405, "method_not_allowed", "Use POST.");
  if (!env.key) return fail(503, "not_configured", "The assistant isn't set up on this site yet: it needs an NVIDIA API key in the site's environment variables.");
  // Only the demo page calls this. A browser on another site says so in its Origin header.
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (origin && host && new URL(origin).host !== host) return fail(403, "forbidden", "This endpoint serves the demo page only.");
  const ip = request.headers.get("x-nf-client-connection-ip") ?? env.ip ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (rateLimited(ip, (env.now ?? Date.now)())) return fail(429, "rate_limited", "The assistant is busy. Try again in a few minutes.");
  if (Number(request.headers.get("content-length") ?? 0) > LIMITS.maxChars * 2) return fail(413, "too_large", "The conversation is too long.");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail(400, "bad_request", "Send JSON.");
  }
  const req = validate(body);
  if (typeof req === "string") return fail(400, "bad_request", req);

  const timing = { ...TIMING, ...env.timing };
  const doFetch = env.fetch ?? fetch;
  const post = (body: Record<string, unknown>, signal: AbortSignal) =>
    doFetch(NVIDIA_URL, {
      method: "POST",
      headers: { authorization: `Bearer ${env.key}`, "content-type": "application/json", accept: body.stream ? "text/event-stream" : "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  const gone = (r: Response) => r.status === 404 || r.status === 410;

  // The safety check. It never stops the assistant working: if the safety model can't be reached, the step
  // goes on and says it wasn't checked.
  const safetyModel = env.safetyModel || SAFETY_MODEL;
  const clockNow = env.now ?? Date.now;
  const screen = async (checked: SafetyCheck["checked"], question: string, answer?: string): Promise<SafetyCheck | undefined> => {
    if (safetyModel === "off") return undefined;
    const models = safetyModel === SAFETY_FALLBACK_MODEL ? [safetyModel] : [safetyModel, SAFETY_FALLBACK_MODEL];
    for (const model of models) {
      // A safety model that just failed is skipped for a while, so every question doesn't wait for it again.
      if ((resting.get(model) ?? 0) > clockNow()) continue;
      try {
        const r = await post(safetyRequest(model, question, answer), AbortSignal.timeout(timing.safetyMs));
        // The status, and the start of NVIDIA's error, go to the function's own log, never to the page.
        if (!r.ok || r.status === 202) console.warn(`Safety model ${model} answered ${r.status}: ${(await r.clone().text().catch(() => "")).slice(0, 200)}`);
        if (gone(r)) {
          resting.set(model, clockNow() + GONE_REST_MS);
          continue;
        }
        if (!r.ok) return { checked, verdict: "unchecked", model };
        const d = (await r.json().catch(() => null)) as { choices?: { message?: { content?: unknown } }[] } | null;
        const text = d?.choices?.[0]?.message?.content;
        return { checked, model, ...parseSafety(typeof text === "string" ? text : "", checked) };
      } catch (err) {
        console.warn(`Safety model ${model} ${isTimeout(err) ? `took over ${Math.round(timing.safetyMs / 1000)} s` : "couldn't be reached"}; skipping it for ${FAILED_REST_MS / 60_000} minutes.`);
        resting.set(model, clockNow() + FAILED_REST_MS);
        return { checked, verdict: "unchecked", model };
      }
    }
    return { checked, verdict: "unchecked" };
  };

  /** What NVIDIA's error status means for the page. Its own error text can echo the request, so it stays here. */
  const upstreamError = (res: Response): { status: number; code: string; error: string } => {
    // The status, and the start of NVIDIA's error, go to the function's own log (and the eval's), never to the page,
    // so an outage on NVIDIA's side shows as one.
    void res.clone().text().then((t) => console.warn(`Model answered ${res.status}: ${t.slice(0, 200)}`), () => console.warn(`Model answered ${res.status}.`));
    if (gone(res)) return { status: 502, code: "model_unavailable", error: "The model provider no longer serves this site's model." };
    const code = res.status === 429 ? "rate_limited" : res.status === 401 || res.status === 403 ? "not_configured" : "upstream";
    return { status: res.status === 429 ? 429 : 502, code, error: code === "not_configured" ? "The model provider turned the site's API key down." : `The model provider answered ${res.status}.` };
  };

  // An agent asked directly still has its question screened, with no routing model.
  if (req.step === "screen") {
    const asked = await screen("question", req.question);
    if (asked?.verdict === "unsafe") return json(422, { code: "blocked", error: "The safety check turned this question down.", safety: asked });
    const reply: StepReply = { message: { content: null }, ...(asked ? { safety: asked } : {}) };
    return json(200, reply);
  }

  if (req.step === "route") {
    // A small, fast model routes, and falls back once to the large one if NVIDIA has retired it. The question
    // is screened while the router works on it. This step answers in one piece, well inside the 40 seconds an
    // edge function has to start its response.
    const model = env.routerModel || ROUTER_MODEL;
    const fallback = env.model || DEFAULT_MODEL;
    const questionCheck = screen("question", req.question);
    let used = model;
    let res: Response;
    try {
      res = await post(modelRequest(req, model), AbortSignal.timeout(timing.routeMs));
      if (gone(res) && model !== fallback) {
        used = fallback;
        res = await post(modelRequest(req, fallback), AbortSignal.timeout(timing.routeMs));
      }
    } catch (err) {
      // A router that runs past its time isn't retried: the page routes by keywords instead.
      const timeout = isTimeout(err);
      return fail(504, timeout ? "timeout" : "upstream", timeout ? "The model took too long to answer." : "Couldn't reach the model.");
    }
    if (!res.ok) {
      const e = upstreamError(res);
      return fail(e.status, e.code, e.error);
    }
    const data = (await res.json().catch(() => null)) as { choices?: { message?: { content?: unknown } }[] } | null;
    const msg = data?.choices?.[0]?.message;
    if (!msg) return fail(502, "upstream", "The model sent no answer.");
    const asked = await questionCheck;
    if (asked?.verdict === "unsafe") return json(422, { code: "blocked", error: "The safety check turned this question down.", safety: asked });
    const reply: StepReply = { message: { content: typeof msg.content === "string" ? msg.content : null }, model: used, ...(asked ? { safety: asked } : {}) };
    return json(200, reply);
  }

  // The agent's step streams. Its headers go out at once, then one JSON object a line: the model's words as it
  // writes them, a restart if another model takes over, keep-alives while it waits, and last the step's reply
  // or an error.
  const agentReq = req;
  const model = env.model || DEFAULT_MODEL;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: StreamEvent) => {
        if (open) controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      const keepAlive = setInterval(() => send({ type: "ping" }), timing.keepAliveMs);
      try {
        let used = model;
        let out = await streamModel(model, (text) => send({ type: "delta", content: text }));
        // The large model is gone, fails or runs past its time: the small, fast model answers the same step.
        if (model !== FALLBACK_MODEL && (out.kind === "timeout" || out.kind === "network" || (out.kind === "status" && gone(out.res)))) {
          console.warn(`Model ${model} ${out.kind === "status" ? `answered ${out.res.status}` : out.kind === "timeout" ? "ran past its time" : "couldn't be reached"}; ${FALLBACK_MODEL} answers this step.`);
          send({ type: "restart" });
          used = FALLBACK_MODEL;
          out = await streamModel(FALLBACK_MODEL, (text) => send({ type: "delta", content: text }));
        }
        if (out.kind === "timeout") return send({ type: "error", code: "timeout", error: "The model took too long to answer." });
        if (out.kind === "network") return send({ type: "error", code: "upstream", error: "Couldn't reach the model." });
        if (out.kind === "status") {
          const e = upstreamError(out.res);
          return send({ type: "error", code: e.code, error: e.error });
        }
        // Sometimes the model writes its tool calls into the text, in its own markup, rather than as tool calls.
        // Those are read back out as calls, so they work and never show as raw markup.
        const msg = textToolCalls(out.message);
        const allowed = new Set<string>(!agentReq.final ? toolsFor(agentReq.agent).map((t) => t.function.name) : []);
        const calls = (msg.tool_calls ?? []).filter((c) => allowed.has(c.function.name)).slice(0, 6);
        let content = msg.content;
        let safety: SafetyCheck | undefined;
        // An answer, as opposed to a request for more tools, is screened with the question it answers. An answer
        // that comes with task proposals is still an answer.
        if (content?.trim() && calls.every((c) => c.function.name === "propose_task")) {
          const first = agentReq.messages[0]!;
          safety = await screen("answer", first.role === "user" ? first.content : "", content);
          if (safety?.verdict === "unsafe") content = BLOCKED_ANSWER;
        }
        send({ type: "reply", message: { content, ...(calls.length ? { tool_calls: calls } : {}) }, model: used, ...(safety ? { safety } : {}) });
      } catch {
        send({ type: "error", code: "upstream", error: "Couldn't reach the model." });
      } finally {
        clearInterval(keepAlive);
        open = false;
        controller.close();
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": STREAM_TYPE, "cache-control": "no-store", "x-content-type-options": "nosniff" } });

  /**
   * Asks one model for the agent's step with streaming on, passing its words on as they come. It gets
   * firstTokenMs to start, idleMs between words and answerTotalMs in all. A reply that isn't a stream, as
   * from a test's fake model, is read whole.
   */
  async function streamModel(name: string, onText: (text: string) => void): Promise<ModelOutcome> {
    const ac = new AbortController();
    const stop = () => ac.abort(new DOMException("The model took too long.", "TimeoutError"));
    let idle = setTimeout(stop, timing.firstTokenMs);
    const total = setTimeout(stop, timing.answerTotalMs);
    const heard = () => {
      clearTimeout(idle);
      idle = setTimeout(stop, timing.idleMs);
    };
    try {
      const res = await post({ ...modelRequest(agentReq, name), stream: true }, ac.signal);
      if (!res.ok) return { kind: "status", res };
      if (!(res.headers.get("content-type") ?? "").includes("text/event-stream") || !res.body) {
        const data = (await res.json().catch(() => null)) as { choices?: { message?: { content?: unknown; tool_calls?: unknown } }[] } | null;
        const m = data?.choices?.[0]?.message;
        if (!m) return { kind: "status", res: new Response(null, { status: 502 }) };
        const content = typeof m.content === "string" ? m.content : null;
        if (content) onText(content);
        return { kind: "ok", message: { content, tool_calls: readCalls(Array.isArray(m.tool_calls) ? (m.tool_calls as RawCall[]) : []) } };
      }
      let content = "";
      const parts: RawCall[] = [];
      let buffer = "";
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          let chunk: { choices?: { delta?: { content?: unknown; tool_calls?: RawCall[] } }[] };
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }
          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;
          if (typeof delta.content === "string" && delta.content) {
            heard();
            content += delta.content;
            onText(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            heard();
            // Tool calls arrive in pieces: an index, then the id and name, then the arguments a few characters at a time.
            for (const piece of delta.tool_calls) {
              const i = typeof piece.index === "number" ? piece.index : parts.length;
              const into = (parts[i] ??= { function: { name: "", arguments: "" } });
              if (typeof piece.id === "string" && piece.id) into.id = piece.id;
              if (typeof piece.function?.name === "string") into.function!.name += piece.function.name;
              if (typeof piece.function?.arguments === "string") into.function!.arguments += piece.function.arguments;
            }
          }
        }
      }
      return { kind: "ok", message: { content: content || null, tool_calls: readCalls(parts.filter(Boolean)) } };
    } catch (err) {
      return { kind: isTimeout(err) || ac.signal.aborted ? "timeout" : "network" };
    } finally {
      clearTimeout(idle);
      clearTimeout(total);
    }
  }
}

/** Safety models that just failed, and until when each is skipped. Each function instance keeps its own. */
const resting = new Map<string, number>();
const GONE_REST_MS = 10 * 60_000;
const FAILED_REST_MS = 2 * 60_000;
/** For tests: forget which safety models failed. */
export function forgetModelHealth(): void {
  resting.clear();
}

const isTimeout = (err: unknown) => err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");

/** The agent step's stream: one of these a line. */
export const STREAM_TYPE = "application/x-ndjson";
export type StreamEvent =
  | { type: "delta"; content: string }
  | { type: "restart" }
  | { type: "ping" }
  | ({ type: "reply" } & StepReply)
  | { type: "error"; code: string; error: string };

interface RawCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: unknown };
}
type ModelOutcome = { kind: "ok"; message: { content: string | null; tool_calls: ToolCall[] } } | { kind: "status"; res: Response } | { kind: "timeout" } | { kind: "network" };

/** A tool call the model wrote as text, in either the <function=…><parameter=…> form or as JSON. */
const TEXT_CALL = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;

/**
 * Moves tool calls that the model wrote into its text, as <tool_call> blocks, out of the text and into the
 * message's tool calls. A block that can't be read is still taken out of the text.
 */
export function textToolCalls(message: { content: string | null; tool_calls?: ToolCall[] }): { content: string | null; tool_calls: ToolCall[] } {
  const calls = [...(message.tool_calls ?? [])];
  const content = message.content;
  if (!content || !content.includes("<tool_call>")) return { content, tool_calls: calls };
  const found: RawCall[] = [];
  for (const [, inner] of content.matchAll(TEXT_CALL)) {
    const body = inner!.trim();
    const fn = /<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/.exec(body);
    if (fn) {
      const args: Record<string, unknown> = {};
      for (const [, key, raw] of fn[2]!.matchAll(/<parameter=([\w.-]+)>([\s\S]*?)(?:<\/parameter>|$)/g)) {
        const value = raw!.trim();
        let parsed: unknown = value;
        // A number, true or false, a list or an object is passed as such; anything else is text.
        if (/^(?:-?\d+(?:\.\d+)?|true|false|null|\[[\s\S]*\]|\{[\s\S]*\})$/.test(value)) {
          try {
            parsed = JSON.parse(value);
          } catch {
            parsed = value;
          }
        }
        args[key!] = parsed;
      }
      found.push({ function: { name: fn[1]!, arguments: JSON.stringify(args) } });
      continue;
    }
    try {
      const j = JSON.parse(body) as { name?: unknown; arguments?: unknown; parameters?: unknown };
      if (typeof j.name === "string") found.push({ function: { name: j.name, arguments: j.arguments ?? j.parameters ?? {} } });
    } catch {
      // Not a call that can be read; it is still dropped from the text below.
    }
  }
  const text = content.replace(TEXT_CALL, "").trim();
  const read = readCalls(found).map((c, i) => ({ ...c, id: `text-call-${calls.length + i}` }));
  return { content: text || null, tool_calls: [...calls, ...read] };
}

/** A model's tool calls in the shape the page sends back, with arguments always as text. */
function readCalls(raw: RawCall[]): ToolCall[] {
  return raw.map((c, i) => {
    const f = c?.function ?? {};
    const args = typeof f.arguments === "string" ? f.arguments : JSON.stringify(f.arguments ?? {});
    return { id: typeof c?.id === "string" && c.id ? c.id.slice(0, 64) : `call-${i}`, type: "function" as const, function: { name: String(f.name ?? ""), arguments: args } };
  });
}

/**
 * Reads a step's reply: the agent's stream, or a whole JSON reply. Calls onDraft with the answer written so far
 * as the model streams it. Throws a StepError for an error reply.
 */
export async function readStep(res: Response, onDraft?: (text: string) => void): Promise<StepReply> {
  if (!(res.headers.get("content-type") ?? "").includes(STREAM_TYPE) || !res.body) {
    const body = (await res.json().catch(() => null)) as (StepReply & { code?: string; error?: string }) | null;
    if (!res.ok || !body?.message) throw new StepError(res.status, body?.code ?? (res.status === 404 ? "not_deployed" : "upstream"), body?.error ?? `The assistant answered ${res.status}.`);
    return body;
  }
  let draft = "";
  let buffer = "";
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += value;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0 || (done && buffer.trim())) {
      const line = (nl >= 0 ? buffer.slice(0, nl) : buffer).trim();
      buffer = nl >= 0 ? buffer.slice(nl + 1) : "";
      if (!line) continue;
      let event: StreamEvent;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type === "delta") {
        draft += event.content;
        onDraft?.(draft);
      } else if (event.type === "restart") {
        draft = "";
        onDraft?.(draft);
      } else if (event.type === "error") throw new StepError(502, event.code, event.error);
      else if (event.type === "reply") {
        const { type: _type, ...reply } = event;
        return reply;
      }
    }
    if (done) break;
  }
  throw new StepError(502, "upstream", "The assistant's answer was cut off.");
}

export class StepError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
