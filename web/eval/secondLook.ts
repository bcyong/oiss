/**
 * Takes a second look at each availability disagreement on the golden day: draws the shelf-camera frame
 * the page draws, sends it through the same server code the site runs to NVIDIA Cosmos Reason, and checks
 * the verdict against what the simulator really had on the shelf.
 *
 *   NVIDIA_API_KEY=... npm run eval:second-look -w web
 *
 * Ten model calls. Prints a table, adds it to the GitHub job summary when there is one, and exits non-zero
 * when the model gives no verdict or gets fewer than 7 of the 10 right. Without a key it says so and exits
 * zero, so a fork's pull request isn't marked failed.
 */
import { appendFileSync } from "node:fs";
import { runDay } from "@oiss/sim";
import { handleSecondLook } from "../src/assistant/secondLookProxy.ts";
import type { SecondLookReply } from "../src/assistant/secondLookShared.ts";
import { clock, disagreementsUpTo, groupDisagreements, indexDay } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import { frameRects, frameStatus, frameTruth } from "../src/shelfFrame.ts";
import { framePng, pngDataUrl } from "./png.ts";

const key = process.env.NVIDIA_API_KEY;
if (!key) {
  console.log("::notice::NVIDIA_API_KEY isn't set, so the second look check didn't run.");
  process.exit(0);
}

// Which Cosmos models NVIDIA hosts right now, so a run shows what to set NVIDIA_VISION_MODEL to if the default goes.
const listed = await fetch("https://integrate.api.nvidia.com/v1/models", { headers: { authorization: `Bearer ${key}` } })
  .then((r) => r.json() as Promise<{ data?: { id: string }[] }>)
  .then((b) => (b.data ?? []).map((m) => m.id).filter((id) => /cosmos|omni|vl\b|vision/i.test(id)))
  .catch(() => []);
console.log(`Vision models NVIDIA lists: ${listed.join(", ") || "none found"}`);

const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const files: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "browser", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster };
const day = indexDay(files);
const groups = groupDisagreements(disagreementsUpTo(day, 24 * 3600)).filter((g) => g.latest.kind === "availability");

const rows: string[] = [];
let right = 0;
let answered = 0;
for (const g of groups) {
  const v = day.facings[g.latest.facing]!;
  const t = g.latest.t;
  const truth = frameTruth(sim.ground, v.facing.id, t)!;
  const slot = truth.rows[truth.target.row]![truth.target.col]!;
  const actual = frameStatus(slot);
  const item = day.items.get(v.facing.gtin)!;
  const image = pngDataUrl(framePng(frameRects(truth)));
  const started = Date.now();
  const res = await handleSecondLook(new Request("https://check.invalid/api/second-look", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image, item: item.name, category: item.category }) }), { key, model: process.env.NVIDIA_VISION_MODEL });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const body = (await res.json()) as SecondLookReply | { code: string; error: string };
  if ("status" in body) {
    answered++;
    if (body.status === actual) right++;
    rows.push(`| ${clock(t)} | ${item.name} | ${slot.units} of ${slot.capacity} | ${actual} | ${body.status} ${body.status === actual ? "✓" : "✗"} | ${body.reason} | ${body.model} | ${seconds}s |`);
  } else rows.push(`| ${clock(t)} | ${item.name} | ${slot.units} of ${slot.capacity} | ${actual} | ${res.status} ${body.code} | ${body.error} | | ${seconds}s |`);
}

const table = [`Second look: ${right} of ${groups.length} right, ${answered} answered.`, "", "| Time | Item | Units on the shelf | Really | Verdict | Reason | Model | Took |", "|---|---|---|---|---|---|---|---|", ...rows].join("\n");
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Second look\n\n${table}\n`);
if (answered === 0 || right < Math.min(7, groups.length)) process.exit(1);
