import { rateLimited } from "./proxy.ts";
export { COSMOS_MODEL, SECOND_LOOK_FALLBACK_MODEL, SECOND_LOOK_MODEL } from "./secondLookShared.ts";
import { SECOND_LOOK_FALLBACK_MODEL, SECOND_LOOK_MODEL, SECOND_LOOK_LIMITS, SECOND_LOOK_STATUSES, type SecondLookInput, type SecondLookReply, type SecondLookStatus } from "./secondLookShared.ts";

/**
 * The server side of the second look: a thin proxy to NVIDIA Nemotron 3 Nano Omni, a vision language model
 * hosted by NVIDIA, that keeps the API key on the server. The page sends a shelf-camera frame and the name
 * of the item the planogram puts on the facing. This function writes the prompt itself and takes back only
 * an availability status, a confidence and a short reason, so the key can be used for this one question.
 * NVIDIA_VISION_MODEL can name another vision model, such as NVIDIA Cosmos Reason once NVIDIA serves it to
 * the key; if that model is gone or gives no verdict, Nemotron 3 Nano Omni is tried once, and the reply
 * names the model that answered.
 *
 * A Cosmos model is asked differently when the page sends a close-up of the outlined facing: it is shown
 * only the close-up, says what it sees and picks how full the space is from a fixed list (a JSON schema
 * holds it to that), and this function applies the store's rule to that. Cosmos sees well but applies
 * "under a quarter" poorly, so letting code make the call fixed half-full facings it called low and verdicts
 * that contradicted its own reason. On 378 fresh test frames Cosmos 3 Nano answered 95% right this way and
 * 87% with the site's question (oiss-metropolis-lab, local-cosmos). COSMOS_URL can point Cosmos at its own
 * OpenAI-compatible server, such as llama.cpp's llama-server, with COSMOS_API_KEY if that server wants one;
 * if that server can't give an answer for any reason, Nemotron 3 Nano Omni is asked once instead.
 */

export interface SecondLookEnv {
  key?: string;
  /** "off" turns the second look off. Any other value names the vision model to use. */
  model?: string;
  /** An OpenAI-compatible base URL, such as http://127.0.0.1:8080/v1, that serves the Cosmos model instead of NVIDIA. */
  cosmosUrl?: string;
  /** The key that server wants, if any. */
  cosmosKey?: string;
  /**
   * A Cloudflare Access service token for a Cosmos server behind Cloudflare Tunnel and Access
   * (COSMOS_ACCESS_CLIENT_ID and COSMOS_ACCESS_CLIENT_SECRET): sent to that server only, so Cloudflare lets
   * the request through and turns everyone else away before they reach it.
   */
  cosmosAccess?: { id: string; secret: string };
  fetch?: typeof fetch;
  now?: () => number;
  /** For tests: shorter limits than the 35 and 20 seconds below. */
  timeoutsMs?: { first: number; fallback: number };
}

export const SECOND_LOOK_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
/**
 * Netlify ends a synchronous function after 60 seconds: the first model gets 35, a fallback what is left.
 * Cosmos 3 Nano answers in 3 to 4 seconds once loaded and about 13 on a cold start, so 35 leaves it plenty.
 */
export const FIRST_TIMEOUT_MS = 35_000;
export const FALLBACK_TIMEOUT_MS = 20_000;

const DATA_URL = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const NAME = /^[\p{L}\p{N} ,.'&%()/-]+$/u;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (status: number, code: string, error: string) => json(status, { code, error });

/** Checks a second look request, or says what is wrong with it. */
export function validateSecondLook(body: unknown): SecondLookInput | string {
  if (!body || typeof body !== "object") return "Send a JSON object.";
  const b = body as Record<string, unknown>;
  if (typeof b.image !== "string" || !DATA_URL.test(b.image)) return "Send the frame as a data URL of a JPEG, PNG or WebP picture.";
  if (b.image.length > SECOND_LOOK_LIMITS.maxImageBytes) return "The frame is too large.";
  if (b.closeUp !== undefined) {
    if (typeof b.closeUp !== "string" || !DATA_URL.test(b.closeUp)) return "Send the close-up as a data URL of a JPEG, PNG or WebP picture.";
    if (b.closeUp.length > SECOND_LOOK_LIMITS.maxImageBytes) return "The close-up is too large.";
  }
  for (const k of ["item", "category"] as const) {
    const v = b[k];
    if (typeof v !== "string" || v.length < 1 || v.length > SECOND_LOOK_LIMITS.maxItemChars || !NAME.test(v)) return `Give the ${k === "item" ? "item's name" : "item's category"} in plain words.`;
  }
  return { image: b.image, item: b.item as string, category: b.category as string, ...(typeof b.closeUp === "string" ? { closeUp: b.closeUp } : {}) };
}

/** The question, written here so the page can't put words of its own to the model. */
export function secondLookPrompt(input: SecondLookInput): string {
  return [
    "This is a frame from a grocery store's shelf camera. Each shelf holds a row of facings, and each facing holds units of one item standing on the shelf above its white price label.",
    `The facing outlined in yellow should hold ${input.item} (${input.category}). Look only inside the yellow outline and count the units you can see there.`,
    "Is that facing out of stock, low on stock or in stock? Out of stock means the outlined facing is completely empty. Even one unit left standing there makes it low on stock, as does anything under a quarter of the space. More than that is in stock.",
    'Think briefly, then answer with one line of JSON and nothing after it, like {"status": "low_stock", "confidence": 0.8, "reason": "Two units left at the front of the shelf."}. status is out_of_stock, low_stock or in_stock.',
  ].join("\n");
}

/** A Cosmos Reason model thinks before it answers; any other model is asked to answer straight away. */
export const reasons = (model: string) => /cosmos/i.test(model);

/** How full the outlined space is, as a Cosmos model is asked to say it. */
export const COSMOS_FULLNESS = ["empty", "one or two units", "under a quarter", "about a quarter", "about half", "about three quarters", "full"] as const;
type Fullness = (typeof COSMOS_FULLNESS)[number];
/** "about a quarter" sits on the line, and a picture that could go either way is most often low, so it counts as low. */
const LOW: ReadonlySet<string> = new Set<Fullness>(["one or two units", "under a quarter", "about a quarter"]);

const COSMOS_SCHEMA = {
  type: "object",
  properties: {
    inside_outline: { type: "string" },
    units_visible: { type: "integer", minimum: 0, maximum: 200 },
    fullness: { type: "string", enum: COSMOS_FULLNESS },
  },
  required: ["inside_outline", "units_visible", "fullness"],
  additionalProperties: false,
};

/** The question for a Cosmos model shown the close-up: what it sees, not a verdict. */
export function cosmosPrompt(input: SecondLookInput): string {
  return [
    "This is a close-up from a grocery store's shelf camera of one facing, outlined in yellow: the space on the shelf above its white price label where units of one item stand. Parts of the neighbouring facings show at the edges.",
    `The facing outlined in yellow should hold ${input.item} (${input.category}). Look only inside the yellow outline.`,
    `First describe what stands inside the outline: how many units, where they stand, and how much of the space is empty shelf. Then give the number of units you can see there, and how full the outlined space is: ${COSMOS_FULLNESS.join(", ")}. Full means units across its whole width, stacked up to the top.`,
    'Answer with JSON: {"inside_outline": "...", "units_visible": <number>, "fullness": "<one of those>"}.',
  ].join("\n");
}

/** Whether a request to this model asks the close-up question. */
const asksCloseUp = (input: SecondLookInput, model: string) => reasons(model) && !!input.closeUp;

export function secondLookRequest(input: SecondLookInput, model: string): Record<string, unknown> {
  if (asksCloseUp(input, model))
    return {
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: cosmosPrompt(input) },
            { type: "image_url", image_url: { url: input.closeUp } },
          ],
        },
      ],
      // Greedy, so the same frame always gets the same answer.
      temperature: 0,
      stream: false,
      max_tokens: 400,
      response_format: { type: "json_schema", json_schema: { name: "observation", schema: COSMOS_SCHEMA } },
    };
  return {
    model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: secondLookPrompt(input) },
          { type: "image_url", image_url: { url: input.image } },
        ],
      },
    ],
    temperature: 0.2,
    top_p: 0.9,
    stream: false,
    ...(reasons(model) ? { max_tokens: 2048 } : { max_tokens: 400, chat_template_kwargs: { enable_thinking: false } }),
  };
}

/** Plain text only, one sentence, no links: the reason goes on the page and into a record. */
function cleanReason(v: unknown): string {
  const text = typeof v === "string" ? v : "";
  const plain = text
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[^\p{L}\p{N} ,.;:'()%-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cut = plain.length > SECOND_LOOK_LIMITS.maxReasonChars ? `${plain.slice(0, SECOND_LOOK_LIMITS.maxReasonChars - 1).replace(/\s+\S*$/, "")}.` : plain;
  return cut;
}

/**
 * The model's verdict from its reply. A reasoning model may think out loud first, so this takes the last
 * JSON object that names a status; failing that, the last status its answer names in words.
 */
export function parseVerdict(text: string): Omit<SecondLookReply, "model"> | null {
  const answer = text.replace(/<think>[\s\S]*?<\/think>/g, " ");
  const objects = answer.match(/\{[^{}]*\}/g) ?? [];
  for (const o of objects.reverse()) {
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(o) as Record<string, unknown>;
    } catch {
      continue;
    }
    const status = typeof v.status === "string" ? v.status.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
    if (!(SECOND_LOOK_STATUSES as readonly string[]).includes(status)) continue;
    const c = typeof v.confidence === "number" ? v.confidence : Number(v.confidence);
    return { status: status as SecondLookStatus, confidence: Number.isFinite(c) ? Math.round(Math.max(0, Math.min(1, c)) * 100) / 100 : 0.7, reason: cleanReason(v.reason) || "No reason given." };
  }
  // Without JSON, take a status named in words only when the answer names just one ("not in stock" names two).
  const words = /\b(out[ _-]of[ _-]stock|low[ _-]on[ _-]stock|low[ _-]stock|in[ _-]stock)\b/gi;
  const named = new Set([...answer.matchAll(words)].map((m) => m[1]!.toLowerCase().charAt(0)));
  if (/\bnot (in|out|low)\b/i.test(answer)) named.add("x");
  if (named.size !== 1) return null;
  const first = [...named][0];
  const status: SecondLookStatus = first === "o" ? "out_of_stock" : first === "l" ? "low_stock" : "in_stock";
  return { status, confidence: 0.6, reason: "The model named a status but gave no reason." };
}

/**
 * The verdict from a Cosmos model's answer to the close-up question: the last JSON object that picks a
 * fullness from the list, with the store's rule applied here. Nothing standing there is out of stock, up to
 * about a quarter full is low and more is in stock. The confidence is the site's own, not the model's: lower
 * for "about a quarter", which sits on the line.
 */
export function parseObservation(text: string): Omit<SecondLookReply, "model"> | null {
  const answer = text.replace(/<think>[\s\S]*?<\/think>/g, " ");
  for (const o of (answer.match(/\{[^{}]*\}/g) ?? []).reverse()) {
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(o) as Record<string, unknown>;
    } catch {
      continue;
    }
    const fullness = typeof v.fullness === "string" ? v.fullness.trim().toLowerCase() : "";
    if (!(COSMOS_FULLNESS as readonly string[]).includes(fullness)) continue;
    const units = typeof v.units_visible === "number" ? v.units_visible : Number(v.units_visible);
    const status: SecondLookStatus = fullness === "empty" || (Number.isFinite(units) && units <= 0) ? "out_of_stock" : LOW.has(fullness) ? "low_stock" : "in_stock";
    // The model describes the outline at length; its first sentence is the reason.
    const said = typeof v.inside_outline === "string" ? (v.inside_outline.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? v.inside_outline) : "";
    return { status, confidence: fullness === "about a quarter" ? 0.5 : 0.8, reason: cleanReason(said) || `Fullness: ${fullness}.` };
  }
  return null;
}

/**
 * Where a model is asked, and with what credentials: a Cosmos model at COSMOS_URL when one is set, with that
 * server's key and Cloudflare Access token; every other model at NVIDIA with the NVIDIA key. Neither ever
 * gets the other's credentials.
 */
function endpointFor(model: string, env: SecondLookEnv): { url: string; headers: Record<string, string>; ownServer: boolean } {
  if (reasons(model) && env.cosmosUrl) {
    const headers: Record<string, string> = {};
    if (env.cosmosKey) headers.authorization = `Bearer ${env.cosmosKey}`;
    if (env.cosmosAccess) {
      headers["cf-access-client-id"] = env.cosmosAccess.id;
      headers["cf-access-client-secret"] = env.cosmosAccess.secret;
    }
    return { url: `${env.cosmosUrl.replace(/\/+$/, "")}/chat/completions`, headers, ownServer: true };
  }
  return { url: SECOND_LOOK_URL, headers: env.key ? { authorization: `Bearer ${env.key}` } : {}, ownServer: false };
}

async function callModel(input: SecondLookInput, model: string, env: SecondLookEnv, timeoutMs: number): Promise<{ ok: true; verdict: Omit<SecondLookReply, "model"> } | { ok: false; status?: number; timeout?: boolean }> {
  const { url, headers, ownServer } = endpointFor(model, env);
  let res: Response;
  try {
    res = await (env.fetch ?? fetch)(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(secondLookRequest(input, model)),
      signal: AbortSignal.timeout(timeoutMs),
      // Cloudflare Access sends a request without a valid token to its login page: take that as a refusal
      // rather than follow it, and never carry the credentials to another address.
      ...(ownServer ? { redirect: "manual" as const } : {}),
    });
  } catch (err) {
    const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    console.warn(`${model} ${timeout ? `didn't answer within ${timeoutMs / 1000} s` : `couldn't be reached: ${err instanceof Error ? err.message : String(err)}`}`);
    return { ok: false, timeout };
  }
  if (!res.ok) {
    // The status and the start of NVIDIA's error go to the function's own log, never to the page.
    console.warn(`${model} answered ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
    return { ok: false, status: res.status };
  }
  const data = (await res.json().catch(() => null)) as { choices?: { message?: { content?: unknown; reasoning_content?: unknown } }[] } | null;
  const msg = data?.choices?.[0]?.message;
  const content = typeof msg?.content === "string" ? msg.content : "";
  const read = asksCloseUp(input, model) ? parseObservation : parseVerdict;
  const verdict = read(content) ?? read(typeof msg?.reasoning_content === "string" ? msg.reasoning_content : "");
  if (!verdict) {
    console.warn(`${model} gave no verdict: ${content.slice(-300)}`);
    return { ok: false, status: 200 };
  }
  return { ok: true, verdict };
}

/** Handles POST /api/second-look. */
export async function handleSecondLook(request: Request, env: SecondLookEnv): Promise<Response> {
  if (request.method !== "POST") return fail(405, "method_not_allowed", "Use POST.");
  if (env.model === "off") return fail(503, "not_configured", "The second look is turned off on this site.");
  const model = env.model || SECOND_LOOK_MODEL;
  // A Cosmos model on its own server needs no NVIDIA key; every other model does.
  if (!env.key && !(reasons(model) && env.cosmosUrl)) return fail(503, "not_configured", "The second look isn't set up on this site yet: it needs an NVIDIA API key in the site's environment variables.");
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (origin && host && new URL(origin).host !== host) return fail(403, "forbidden", "This endpoint serves the demo page only.");
  const ip = request.headers.get("x-nf-client-connection-ip") ?? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (rateLimited(`second-look:${ip}`, (env.now ?? Date.now)())) return fail(429, "rate_limited", "The second look is busy. Try again in a few minutes.");
  // Room for the frame and its close-up.
  if (Number(request.headers.get("content-length") ?? 0) > SECOND_LOOK_LIMITS.maxImageBytes * 2 + 2_000) return fail(413, "too_large", "The frame is too large.");
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail(400, "bad_request", "Send JSON.");
  }
  const input = validateSecondLook(body);
  if (typeof input === "string") return fail(400, "bad_request", input);

  const timeouts = env.timeoutsMs ?? { first: FIRST_TIMEOUT_MS, fallback: FALLBACK_TIMEOUT_MS };
  const first = await callModel(input, model, env, timeouts.first);
  if (first.ok) return json(200, { model, ...first.verdict } satisfies SecondLookReply);
  // Try Nemotron 3 Nano Omni once when the model asked first gave no verdict, and there is an NVIDIA key to
  // ask it with. A Cosmos model on its own server (COSMOS_URL) shares nothing with NVIDIA, so any failure
  // there falls back: unreachable, too slow, busy, turned down or wrong. At NVIDIA the other model is behind
  // the same endpoint and key, so there is no second try when NVIDIA couldn't be reached, ran out of time,
  // is busy or turned the key down; only when the model is gone, refuses the picture or gives no verdict.
  const ownServer = reasons(model) && !!env.cosmosUrl;
  const nvidiaMightAnswer = !first.timeout && first.status !== undefined && first.status !== 429 && first.status !== 401 && first.status !== 403;
  if (env.key && model !== SECOND_LOOK_FALLBACK_MODEL && (ownServer || nvidiaMightAnswer)) {
    const second = await callModel(input, SECOND_LOOK_FALLBACK_MODEL, env, timeouts.fallback);
    if (second.ok) return json(200, { model: SECOND_LOOK_FALLBACK_MODEL, ...second.verdict } satisfies SecondLookReply);
  }
  if (first.timeout) return fail(504, "timeout", "The vision model took too long to answer.");
  if (first.status === 429) return fail(429, "rate_limited", "The vision model is busy. Try again in a few minutes.");
  if (first.status === 401 || first.status === 403) return fail(502, "not_configured", "The vision model turned the site's API key down.");
  if (first.status === undefined) return fail(502, "upstream", "Couldn't reach the vision model.");
  return fail(502, "upstream", first.status === 200 ? "The vision model gave no answer." : `The vision model answered ${first.status}.`);
}
