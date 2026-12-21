/**
 * Takes a second look at each availability disagreement on the golden day: draws the shelf-camera frame
 * the page draws, sends it through the same server code the site runs to NVIDIA's vision model, and checks
 * the verdict against what the simulator really had on the shelf.
 *
 *   NVIDIA_API_KEY=... npm run eval:second-look -w web
 *   COSMOS_URL=http://127.0.0.1:8080/v1 NVIDIA_VISION_MODEL=nvidia/cosmos3-nano-reasoner npm run eval:second-look -w web
 *
 * The second form asks a Cosmos model on its own OpenAI-compatible server, such as llama.cpp's, with no
 * NVIDIA key; add COSMOS_ACCESS_CLIENT_ID and COSMOS_ACCESS_CLIENT_SECRET when it sits behind Cloudflare Access. A Cosmos model is sent the close-up of the outlined facing, as the page sends it.
 *
 * Ten model calls. Prints a table, adds it to the GitHub job summary when there is one, and exits non-zero
 * when the model gives no verdict or gets fewer than 7 of the 10 right. Without a key or a Cosmos server it
 * says so and exits zero, so a fork's pull request isn't marked failed.
 */
import { appendFileSync } from "node:fs";
import { runDay } from "@oiss/sim";
import { handleSecondLook } from "../src/assistant/secondLookProxy.ts";
import type { SecondLookReply } from "../src/assistant/secondLookShared.ts";
import { crossCheck } from "../src/crossCheck.ts";
import { clock, disagreementsUpTo, groupDisagreements, indexDay } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import { closeUpRects, frameRects, frameStatus, frameTruth } from "../src/shelfFrame.ts";
import { framePng, pngDataUrl } from "./png.ts";
import { retryWhenLimited, waitNote } from "./backoff.ts";
import { annotate, providerDown } from "./outage.ts";

const key = process.env.NVIDIA_API_KEY;
const cosmosUrl = process.env.COSMOS_URL;
const { COSMOS_ACCESS_CLIENT_ID: accessId, COSMOS_ACCESS_CLIENT_SECRET: accessSecret } = process.env;
const cosmosAccess = accessId && accessSecret ? { id: accessId, secret: accessSecret } : undefined;
if (!key && !cosmosUrl) {
  console.log("::notice::NVIDIA_API_KEY isn't set, so the second look check didn't run.");
  process.exit(0);
}

// Which vision models NVIDIA hosts right now, Cosmos included, so a run shows what NVIDIA_VISION_MODEL could name.
const listed = !key ? [] : await fetch("https://integrate.api.nvidia.com/v1/models", { headers: { authorization: `Bearer ${key}` } })
  .then((r) => r.json() as Promise<{ data?: { id: string }[] }>)
  .then((b) => (b.data ?? []).map((m) => m.id).filter((id) => /cosmos|omni|vl\b|vision/i.test(id)))
  .catch(() => []);
if (key) console.log(`Vision models NVIDIA lists: ${listed.join(", ") || "none found"}`);

const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const files: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "browser", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster };
const day = indexDay(files);
const groups = groupDisagreements(disagreementsUpTo(day, 24 * 3600)).filter((g) => g.latest.kind === "availability");

const rows: string[] = [];
let right = 0;
let answered = 0;
let missed = 0;
let flagged = 0;
// Frames NVIDIA never looked at because its vision model answered 5xx. They aren't counted as wrong.
const down: string[] = [];
for (const g of groups) {
  const v = day.facings[g.latest.facing]!;
  const t = g.latest.t;
  const truth = frameTruth(sim.ground, v.facing.id, t)!;
  const slot = truth.rows[truth.target.row]![truth.target.col]!;
  const actual = frameStatus(slot);
  const item = day.items.get(v.facing.gtin)!;
  const image = pngDataUrl(framePng(frameRects(truth)));
  const close = closeUpRects(truth);
  const closeUp = pngDataUrl(framePng(close.rects, close.w, close.h));
  const started = Date.now();
  // A 429 from NVIDIA (or the Cosmos server) isn't about the frame: wait with backoff and ask again.
  const res = await retryWhenLimited(() => handleSecondLook(new Request("https://check.invalid/api/second-look", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image, closeUp, item: item.name, category: item.category }) }), { key, model: process.env.NVIDIA_VISION_MODEL, cosmosUrl, cosmosKey: process.env.COSMOS_API_KEY, cosmosAccess }), { limited: (r) => r.status === 429, onWait: (ms, wait) => console.log(waitNote("The vision model", ms, wait)) });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const body = (await res.json()) as SecondLookReply | { code: string; error: string };
  if ("status" in body) {
    answered++;
    if (body.status === actual) right++;
    // What the cross-check against the facing's other records says, using only records from before the frame.
    const check = crossCheck(day, g.latest, t, body.status).verdict;
    if (body.status !== actual && check === "conflicts") flagged++;
    if (body.status !== actual) missed++;
    rows.push(`| ${clock(t)} | ${item.name} | ${slot.units} of ${slot.capacity} | ${actual} | ${body.status} ${body.status === actual ? "✓" : "✗"} | ${check} | ${body.reason} | ${body.model} | ${seconds}s |`);
  } else if (providerDown(body.error)) {
    down.push(body.error);
    rows.push(`| ${clock(t)} | ${item.name} | ${slot.units} of ${slot.capacity} | ${actual} | not checked, NVIDIA down | | ${body.error} | | ${seconds}s |`);
  } else rows.push(`| ${clock(t)} | ${item.name} | ${slot.units} of ${slot.capacity} | ${actual} | ${res.status} ${body.code} | | ${body.error} | | ${seconds}s |`);
}

const checked = groups.length - down.length;
const downNote = down.length ? `${down.length} of ${groups.length} frames weren't checked because NVIDIA's vision model was down (${[...new Set(down)].join(" ")})` : "";
const table = [`Second look: ${right} of ${checked} checked right, ${answered} answered. The cross-check flagged ${flagged} of ${missed} wrong answers.${downNote ? ` ${downNote}.` : ""}`, "", "| Time | Item | Units on the shelf | Really | Verdict | Cross-check | Reason | Model | Took |", "|---|---|---|---|---|---|---|---|---|", ...rows].join("\n");
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Second look\n\n${table}\n`);
// 7 of the 10 frames have to be right, or the same share of those NVIDIA could look at. An outage alone gets its
// own annotation, and fails the run only when no frame could be checked, so a run that checked nothing never passes.
const tooFewRight = checked > 0 && (answered === 0 || right < Math.ceil(0.7 * checked));
if (down.length && !checked) console.log(annotate("error", "NVIDIA was down", `No frames were checked: ${downNote}.`));
else if (down.length) console.log(annotate("warning", "NVIDIA was down for some frames", `${downNote}.`));
if (tooFewRight) console.log(annotate("error", "Wrong verdicts", `${right} of ${checked} checked frames were right.`));
if (tooFewRight || !checked) process.exit(1);
