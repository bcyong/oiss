/**
 * Exports second-look cases as cases.json and PNG frames, for scoring a vision model outside the site: for each seed, every availability disagreement on that
 * simulated day, picked, drawn and worded exactly as eval/secondLook.ts does for the live check.
 *
 *   npm run export:cases -w web -- <out-dir> <date> <seed> [<seed> ...]
 *
 * Writes <out-dir>/cases.json, each frame as <out-dir>/frames/case-NNN.png and the close-up of its outlined
 * facing, as the page sends it to a Cosmos model, as case-NNN-close-up.png. Seed 20261117 gives the ten
 * frames the live check scores, byte for byte.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDay } from "@oiss/sim";
import { secondLookPrompt } from "../src/assistant/secondLookProxy.ts";
import { clock, disagreementsUpTo, groupDisagreements, indexDay } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import { closeUpRects, frameRects, frameStatus, frameTruth } from "../src/shelfFrame.ts";
import { framePng } from "./png.ts";

const [out, date, ...seedArgs] = process.argv.slice(2);
if (!out || !date || !seedArgs.length) {
  console.error("usage: node eval/exportCases.ts <out-dir> <date> <seed> [<seed> ...]");
  process.exit(2);
}
const seeds = seedArgs.map(Number);
mkdirSync(join(out, "frames"), { recursive: true });

const cases: Record<string, unknown>[] = [];
for (const seed of seeds) {
  const sim = runDay({ seed, date });
  const files: DayFiles = { store: sim.records.storeLayout.oissstore, date, seed, origin: "browser", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster };
  const day = indexDay(files);
  const groups = groupDisagreements(disagreementsUpTo(day, 24 * 3600)).filter((g) => g.latest.kind === "availability");
  for (const g of groups) {
    const v = day.facings[g.latest.facing]!;
    const t = g.latest.t;
    const truth = frameTruth(sim.ground, v.facing.id, t)!;
    const slot = truth.rows[truth.target.row]![truth.target.col]!;
    const item = day.items.get(v.facing.gtin)!;
    const id = cases.length + 1;
    const frame = `frames/case-${String(id).padStart(3, "0")}.png`;
    const closeUp = `frames/case-${String(id).padStart(3, "0")}-close-up.png`;
    const close = closeUpRects(truth);
    writeFileSync(join(out, frame), framePng(frameRects(truth)));
    writeFileSync(join(out, closeUp), framePng(close.rects, close.w, close.h));
    cases.push({ id, seed, frame, closeUp, time: clock(t), item: item.name, category: item.category, units: slot.units, capacity: slot.capacity, expected: frameStatus(slot), prompt: secondLookPrompt({ image: "", item: item.name, category: item.category }) });
  }
  console.log(`seed ${seed}: ${groups.length} cases`);
}
const about = `${cases.length} shelf-camera frames from the OISS demo's synthetic grocery store (${date}, seeds ${seeds.join(", ")}), one per availability disagreement, picked, drawn and worded as web/eval/secondLook.ts does. expected is what the simulator really had on the outlined facing.`;
writeFileSync(join(out, "cases.json"), JSON.stringify({ about, statuses: ["out_of_stock", "low_stock", "in_stock"], cases }, null, 2) + "\n");
console.log(`${cases.length} cases -> ${out}`);
