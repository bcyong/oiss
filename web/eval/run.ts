/**
 * Asks the assistant the sample questions at three times on the golden day, through the same server
 * code the site runs, and checks each answer against the tool results it was written from.
 *
 *   NVIDIA_API_KEY=... npm run eval:assistant -w web
 *   EVAL_URL=https://<deploy preview>/api/assistant npm run eval:assistant -w web
 *   EVAL_AT=18 NVIDIA_API_KEY=... npm run eval:assistant -w web
 *
 * EVAL_AT asks at some of the times only, as hours of the day: 9, 13 and 18, or several such as 9,13. CI runs
 * each time as its own job, so one that NVIDIA's rate limit cuts short can be run again on its own.
 *
 * The second form asks a deployed site's assistant instead, with the key that site already has.
 * A question the safety check turns down counts as a failure, since every sample question is an
 * ordinary store question. The model words each answer a little differently from run to run, so an answer that
 * fails a check is asked once more, and the question counts as passed if the second answer passes; the log and
 * the job summary still show every first-try miss. A question whose model call runs past the server's time limit fails
 * outright, since a visitor would see that as an error; the log times every step, so a slow model shows before
 * it times out. A 429 (too many requests) from NVIDIA or a deployed site isn't held against a question: the
 * step waits with backoff (15 s, doubling to 2 minutes, up to 8 times) and is asked again (see backoff.ts). About 30 model calls, and a safety check on each question and answer, plus three looks at a shelf by the vision model at each time for the question that asks whether the empty shelves are really empty. Prints a table, adds it to the GitHub job summary when there is one, and exits
 * non-zero when an answer fails a check. A question NVIDIA never answers because its model answered 5xx (an outage
 * on NVIDIA's side, such as 503 "content safety screening is temporarily unavailable") isn't counted as failed: it's
 * reported as not checked, with a warning on the run, and the run fails only if no answer at all could be checked
 * (see outage.ts). Without a key it says so and exits zero, so a fork's pull request isn't marked failed.
 */
import { appendFileSync } from "node:fs";
import { DISTRICT_PEERS, runDay } from "@oiss/sim";
import { simulatePeerStore } from "../src/peers.ts";
import { SAMPLE_QUESTIONS } from "../src/assistant/agents.ts";
import { DEFAULT_MODEL, FALLBACK_MODEL, handleAssistant, type StepRequest } from "../src/assistant/proxy.ts";
import { handleForecast } from "../src/assistant/forecastProxy.ts";
import type { Forecaster } from "../src/assistant/forecast.ts";
import { ask, AssistantError, httpStep, stepReply, type Step } from "../src/assistant/run.ts";
import { clock, indexDay } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import { retryWhenLimited, waitNote } from "./backoff.ts";
import { checkAnswer, type Finding } from "./checks.ts";
import { annotate, providerDown } from "./outage.ts";
import type { Looker } from "../src/assistant/look.ts";
import { handleSecondLook } from "../src/assistant/secondLookProxy.ts";
import type { SecondLookInput, SecondLookReply } from "../src/assistant/secondLookShared.ts";
import { lookAt } from "../src/secondLook.ts";
import { closeUpRects, frameRects, frameTruth } from "../src/shelfFrame.ts";
import { framePng, pngDataUrl } from "./png.ts";

// The times of day to ask at, as hours: all of them unless EVAL_AT names some.
const HOURS = [9, 13, 18];
const asked = (process.env.EVAL_AT ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (asked.some((h) => !HOURS.includes(Number(h)))) {
  console.error(`EVAL_AT takes hours from ${HOURS.join(", ")}, such as 18 or 9,13; it was "${process.env.EVAL_AT}".`);
  process.exit(2);
}
const atHours = asked.length ? HOURS.filter((h) => asked.map(Number).includes(h)) : HOURS;

const key = process.env.NVIDIA_API_KEY;
const url = process.env.EVAL_URL;
if (!key && !url) {
  console.log("::notice::NVIDIA_API_KEY isn't set, so the assistant eval didn't run.");
  process.exit(0);
}

const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const files: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "browser", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster, vendorFeeds: { mockLpAlerts: sim.vendorExports.mockLpAlerts } };
const day = indexDay(files);
const TIMES = atHours.map((h) => h * 3600);
// The district's other stores, for questions that compare stores, simulated once as the page does in its workers.
const peers = DISTRICT_PEERS.map((p) => simulatePeerStore(p.id, "2026-11-17"));
const loadPeers = async () => peers;

interface Row {
  time: string;
  question: string;
  agent?: string;
  findings: Finding[];
  error?: string;
  /** The error was NVIDIA's model being down or out of reach (a 5xx), so the answer wasn't checked at all. */
  outage?: boolean;
  text?: string;
  /** The safety check's verdicts, so a run shows whether the safety model answered at all. */
  safety?: string;
  proposals?: number;
  turnedDown?: number;
  /** What the first answer failed on, when it took a second try. */
  firstTry?: string;
  /** Seconds the whole question took, and its slowest model step. */
  seconds?: number;
  slowest?: number;
}

/** Every model step's time, so the log shows how close each comes to the server's limit. */
const stepTimes: { question: string; time: string; step: string; seconds: number; firstWords?: number; model?: string; error?: string }[] = [];
const answerModel = process.env.NVIDIA_MODEL || DEFAULT_MODEL;

// The stock forecast goes to NVIDIA Kumo Relational the same way: in process, or through a deployed site.
let forecastNote = "";
// A 429 from Kumo, or from the site, is waited out and asked again (see backoff.ts).
const forecastUrl = url?.replace(/\/api\/assistant\/?$/, "/api/forecast");
const callForecast: Forecaster = async (input) => {
  const send = () =>
    forecastUrl
      ? fetch(forecastUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })
      : handleForecast(new Request("https://eval.invalid/api/forecast", { method: "POST", headers: { "content-type": "application/json", "x-nf-client-connection-ip": `eval-forecast-${n}` }, body: JSON.stringify(input) }), { key, forecast: process.env.NVIDIA_FORECAST });
  const res = await retryWhenLimited(send, { limited: (r) => r.status === 429, onWait: (ms, wait) => console.log(waitNote("The forecast", ms, wait)) });
  const body = (await res.json().catch(() => null)) as { model: string; probabilities: (number | null)[]; error?: string } | null;
  if (!res.ok || !body || !Array.isArray(body.probabilities)) throw new Error(body?.error ?? `The forecast answered ${res.status}.`);
  return body;
};
// What the forecast did, so a run shows whether Kumo answered at all.
const forecaster: Forecaster = async (input) => {
  try {
    const reply = await callForecast(input);
    forecastNote = `${reply.model} scored ${reply.probabilities.filter((p) => p !== null).length} of ${input.predict.length} facings from ${input.context.length} labeled rows`;
    return reply;
  } catch (err) {
    forecastNote = `failed: ${err instanceof Error ? err.message : String(err)}`;
    throw err;
  }
};

// A look the Availability agent asks for: the frame the page would draw, from the simulator's own shelf, read by the
// site's vision model in process, or through a deployed site. Like the page, its records go into the day.
const lookUrl = url?.replace(/\/api\/assistant\/?$/, "/api/second-look");
const cosmosAccess = process.env.COSMOS_ACCESS_CLIENT_ID && process.env.COSMOS_ACCESS_CLIENT_SECRET ? { id: process.env.COSMOS_ACCESS_CLIENT_ID, secret: process.env.COSMOS_ACCESS_CLIENT_SECRET } : undefined;
const askVision = async (input: SecondLookInput): Promise<SecondLookReply> => {
  const send = () =>
    lookUrl
      ? fetch(lookUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })
      : handleSecondLook(new Request("https://eval.invalid/api/second-look", { method: "POST", headers: { "content-type": "application/json", "x-nf-client-connection-ip": `eval-look-${n}` }, body: JSON.stringify(input) }), { key, model: process.env.NVIDIA_VISION_MODEL, cosmosUrl: process.env.COSMOS_URL, cosmosKey: process.env.COSMOS_API_KEY, cosmosAccess });
  const res = await retryWhenLimited(send, { limited: (r) => r.status === 429, onWait: (ms, wait) => console.log(waitNote("The vision model", ms, wait)) });
  const body = (await res.json().catch(() => null)) as (SecondLookReply & { error?: string }) | null;
  if (!res.ok || !body || typeof body.status !== "string") throw new Error(body?.error ?? `The second look answered ${res.status}.`);
  return body;
};
let lookSeq = 0;
const looker: Looker = (targets, at) =>
  Promise.all(
    targets.map((target) => {
      const truth = frameTruth(sim.ground, target.facing, at);
      if (!truth) return { target, ok: false as const, error: "Couldn't draw a frame of that facing." };
      const close = closeUpRects(truth);
      return lookAt(day, target, at, ++lookSeq, { image: pngDataUrl(framePng(frameRects(truth))), closeUp: pngDataUrl(framePng(close.rects, close.w, close.h)) }, askVision);
    }),
  );

const rows: Row[] = [];
let n = 0;
for (const t of TIMES) {
  for (const question of SAMPLE_QUESTIONS) {
    n++;
    forecastNote = "";
    // The tool results the model last saw, which every fact in the answer has to come from.
    let toolText = "";
    const timed: Step = async (req: StepRequest, onDraft) => {
      let started = Date.now();
      let firstWords: number | undefined;
      const name = req.step === "route" || req.step === "screen" ? req.step : req.messages.at(-1)?.role === "user" && req.messages.length > 1 ? "propose" : req.final ? "final" : "agent";
      const record = (extra: { model?: string; error?: string }) => stepTimes.push({ question, time: clock(t), step: name, seconds: (Date.now() - started) / 1000, firstWords, ...extra });
      try {
        const reply = await stepWithin(req, (draft) => {
          firstWords ??= (Date.now() - started) / 1000;
          onDraft?.(draft);
        }, () => (started = Date.now()));
        record({ model: reply.model });
        return reply;
      } catch (err) {
        record({ error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    };
    const step: Step = async (req: StepRequest, onDraft) => {
      if (req.step === "agent") toolText = req.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
      if (url) return httpStep(url)(req, onDraft);
      // Each question looks like its own visitor, so the server's per-visitor limit doesn't trip.
      const res = await handleAssistant(new Request("https://eval.invalid/api/assistant", { method: "POST", headers: { "content-type": "application/json", "x-nf-client-connection-ip": `eval-${n}` }, body: JSON.stringify(req) }), { key, model: process.env.NVIDIA_MODEL, routerModel: process.env.NVIDIA_ROUTER_MODEL, safetyModel: process.env.NVIDIA_SAFETY_MODEL });
      return stepReply(res, onDraft);
    };
    // A 429 isn't about the answer: NVIDIA's rate limit (which runs close together pass), or a deployed site's
    // per-visitor limit (60 steps in 10 minutes from this one machine). Either way, wait with backoff and ask
    // again rather than fail the question; the wait isn't counted in the step's time.
    const stepWithin = (req: StepRequest, onDraft: (draft: string) => void, waited: () => void) =>
      retryWhenLimited(() => step(req, onDraft), {
        limitedError: (err) => err instanceof AssistantError && err.code === "rate_limited",
        onWait: (ms, wait) => console.log(waitNote(url ? "The site or NVIDIA" : "NVIDIA", ms, wait)),
        sleep: async (ms) => {
          await new Promise((r) => setTimeout(r, ms));
          waited();
        },
      });
    const attempt = async (): Promise<Row> => {
      try {
        const a = await ask(day, t, question, timed, undefined, loadPeers, forecaster, undefined, { looker });
        const verdict = (c?: { verdict: string; model?: string }) => (c ? `${c.verdict}${c.model ? ` (${c.model})` : ""}` : "off");
        return { time: clock(t), question, agent: a.agent, findings: checkAnswer(a, toolText, question), text: a.text, safety: `question ${verdict(a.safety.question)}, answer ${verdict(a.safety.answer)}`, proposals: a.proposals.length, turnedDown: a.turnedDown.length };
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return { time: clock(t), question, findings: [], error, ...(providerDown(error) ? { outage: true } : {}) };
      }
    };
    const firstStep = stepTimes.length;
    const started = Date.now();
    let row = await attempt();
    // An answer that fails a check gets one more try, since the model words it differently each time. A safety
    // refusal or a server error isn't retried here: those say something about the setup, not the wording.
    if (!row.error && row.findings.length) {
      const miss = row.findings.map((f) => `${f.check}: ${f.detail}`).join("; ");
      console.log(`retry ${row.time}  ${question}`);
      console.log(`        first answer failed: ${miss}`);
      if (row.text) for (const line of row.text.split("\n")) console.log(`        | ${line}`);
      const second = await attempt();
      // A second try NVIDIA didn't answer leaves the first answer, which did fail its checks, as the result.
      if (second.outage) console.log(`        second try not answered: ${second.error}`);
      row = second.outage ? row : { ...second, firstTry: miss };
    }
    const mine = stepTimes.slice(firstStep);
    rows.push({ ...row, seconds: (Date.now() - started) / 1000, slowest: Math.max(0, ...mine.map((s) => s.seconds)) });
    const r = rows.at(-1)!;
    console.log(`${r.outage ? "DOWN " : r.error ? "ERROR" : r.findings.length ? "FAIL " : "pass "} ${r.time}  ${question}${r.firstTry && !r.error && !r.findings.length ? " (on the second try)" : ""}`);
    if (r.safety) console.log(`        safety: ${r.safety}; ${r.proposals} task(s) proposed, ${r.turnedDown ?? 0} turned down by the store's rules`);
    if (forecastNote) console.log(`        forecast: ${forecastNote}`);
    console.log(`        ${r.seconds!.toFixed(1)} s in all: ${mine.map((s) => `${s.step} ${s.seconds.toFixed(1)} s${s.firstWords !== undefined ? ` (words from ${s.firstWords.toFixed(1)} s)` : ""}${s.error ? " (error)" : s.step !== "route" && s.model === FALLBACK_MODEL && answerModel !== FALLBACK_MODEL ? " (fast model)" : ""}`).join(", ")}`);
    for (const f of r.findings) console.log(`        ${f.check}: ${f.detail}`);
    if (r.error) console.log(`        ${r.error}`);
    // A failed answer's own words, so the log shows what the check caught.
    if (r.findings.length && r.text) for (const line of r.text.split("\n")) console.log(`        | ${line}`);
  }
}

// An answer that failed a check, or an error that's about the setup, fails the run. A question NVIDIA never
// answered because its model was down isn't held against the assistant: it's reported as not checked.
const failed = rows.filter((r) => (r.error && !r.outage) || r.findings.length);
const down = rows.filter((r) => r.outage);
const checked = rows.length - down.length;
const passed = checked - failed.length;
const downNote = down.length ? `${down.length} of ${rows.length} questions weren't checked because NVIDIA's models were down (${[...new Set(down.map((r) => r.error))].join(" ")})` : "";
const agentSteps = stepTimes.filter((s) => s.step !== "route");
const slowest = [...stepTimes].sort((a, b) => b.seconds - a.seconds)[0];
const handedOver = agentSteps.filter((s) => s.model === FALLBACK_MODEL && answerModel !== FALLBACK_MODEL).length;
const timedOut = stepTimes.filter((s) => s.error && /too long/i.test(s.error)).length;
const pct = (p: number) => {
  const xs = agentSteps.filter((s) => !s.error).map((s) => s.seconds).sort((a, b) => a - b);
  return xs.length ? xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]!.toFixed(1) : "-";
};
const timing = `Model steps: ${stepTimes.length}; answering steps took ${pct(50)} s at the median and ${pct(90)} s at the 90th percentile; slowest ${slowest ? `${slowest.seconds.toFixed(1)} s (${slowest.step}, ${slowest.time}, "${slowest.question}")` : "-"}; ${handedOver} handed to the fast model after a timeout; ${timedOut} timed out.`;
const retried = rows.filter((r) => r.firstTry && !r.error && !r.findings.length);
const cell = (s: string) => s.replaceAll("|", "\\|").replaceAll("\n", "<br>");
const summary = [
  `## Assistant answer check${atHours.length < HOURS.length ? ` at ${TIMES.map((t) => clock(t)).join(", ")}` : ""}: ${passed} of ${checked} passed${retried.length ? `, ${retried.length} after a second try` : ""}${down.length ? `, ${down.length} not checked (NVIDIA down)` : ""}`,
  "",
  ...(downNote ? [`**${downNote}.** That's NVIDIA's side, not the assistant's answers.`, ""] : []),
  timing,
  "",
  "| Time | Question | Agent | Safety | Proposed | Seconds (slowest step) | Result |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map((r) => `| ${r.time} | ${cell(r.question)} | ${r.agent ?? ""} | ${r.safety ?? ""} | ${r.proposals ?? ""} | ${r.seconds?.toFixed(1) ?? ""} (${r.slowest?.toFixed(1) ?? ""}) | ${r.outage ? `Not checked, NVIDIA down: ${cell(r.error!)}` : r.error ? `Error: ${cell(r.error)}` : r.findings.length ? cell(r.findings.map((f) => `${f.check}: ${f.detail}`).join("\n")) : r.firstTry ? `Pass on the second try (first: ${cell(r.firstTry)})` : "Pass"} |`),
  "",
  ...failed.filter((r) => r.text).flatMap((r) => [`<details><summary>${r.time}: ${cell(r.question)}</summary>`, "", r.text!, "", "</details>", ""]),
].join("\n");
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
console.log(`\n${timing}`);
console.log(`${passed} of ${checked} checked answers passed${retried.length ? `, ${retried.length} of them on a second try` : ""}.`);
if (downNote) console.log(`${downNote}.`);
// Wrong answers fail the run. An outage alone gets its own annotation: a warning when some answers were still
// checked, and a failure when NVIDIA answered none of them, so a run that checked nothing never shows as passed.
if (down.length && !checked) console.log(annotate("error", "NVIDIA was down", `No answers were checked: ${downNote}.`));
else if (down.length) console.log(annotate("warning", "NVIDIA was down for some questions", `${downNote}.`));
if (failed.length) console.log(annotate("error", "Wrong answers", `${failed.length} of ${checked} checked answers failed.`));
process.exit(failed.length || !checked ? 1 : 0);
