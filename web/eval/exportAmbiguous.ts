/**
 * Exports deliberately ambiguous second-look cases as cases.json and PNG frames, for scoring a vision model outside the site. Each starts from a real
 * availability disagreement on a simulated day (as eval/secondLook.ts picks them) and changes only the units on
 * the outlined facing, or on its neighbours, to sit on one of the frame's hard edges. Frames are drawn, and
 * the expected answer worked out, with the site's own frameRects and frameStatus.
 *
 *   npm run export:ambiguous -w web -- <out-dir> <date> <per-kind> <seed> [<seed> ...]
 *
 * Writes <out-dir>/cases.json, frames/amb-NNN.png and each frame's close-up as frames/amb-NNN-close-up.png.
 *
 * Kinds (12 spots per facing; spots shown = round(units / capacity * 12); in_stock from 25% full):
 *   two-spots          2 spots shown, under 25% full            -> low_stock
 *   three-spots-low    3 spots shown, 20.8% to under 25% full   -> low_stock  } the same picture:
 *   three-spots-in     3 spots shown, 25% to 29.2% full         -> in_stock   } no model can tell them apart
 *   four-spots         4 spots shown, over 25% full             -> in_stock
 *   one-unit           a single unit left                        -> low_stock
 *   empty-full-around  outlined facing empty, neighbours full    -> out_of_stock
 *   low-empty-around   1-2 spots on the facing, neighbours empty -> low_stock
 *   misplaced-only     the one unit left is a different item     -> low_stock (as the site counts it)
 *   full               at capacity, all 12 spots                 -> in_stock
 *   half               about half full, 6 spots                  -> in_stock
 *   full-empty-around  outlined facing near full, neighbours empty -> in_stock
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDay } from "@oiss/sim";
import { secondLookPrompt } from "../src/assistant/secondLookProxy.ts";
import { clock, disagreementsUpTo, groupDisagreements, indexDay } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import { closeUpRects, frameRects, frameStatus, frameTruth, shownUnits, type FrameSlot, type FrameTruth } from "../src/shelfFrame.ts";
import { framePng } from "./png.ts";

const [out, date, perKindArg, ...seedArgs] = process.argv.slice(2);
if (!out || !date || !perKindArg || !seedArgs.length) {
  console.error("usage: node eval/exportAmbiguous.ts <out-dir> <date> <per-kind> <seed> [<seed> ...]");
  process.exit(2);
}
const perKind = Number(perKindArg);
mkdirSync(join(out, "frames"), { recursive: true });

/** The units, if any, that put a facing of this capacity in the wanted band. */
function unitsFor(capacity: number, ok: (u: number) => boolean): number | null {
  const fits: number[] = [];
  for (let u = 0; u <= capacity; u++) if (ok(u)) fits.push(u);
  return fits.length ? fits[Math.floor(fits.length / 2)]! : null;
}
const fill = (u: number, c: number) => u / c;

type Kind = { name: string; target?: (s: FrameSlot) => number | null; neighbours?: (s: FrameSlot) => number; misplaced?: boolean };
const KINDS: Kind[] = [
  { name: "two-spots", target: (s) => unitsFor(s.capacity, (u) => shownUnits(u, s.capacity) === 2 && fill(u, s.capacity) < 0.25) },
  { name: "three-spots-low", target: (s) => unitsFor(s.capacity, (u) => shownUnits(u, s.capacity) === 3 && fill(u, s.capacity) < 0.25) },
  { name: "three-spots-in", target: (s) => unitsFor(s.capacity, (u) => shownUnits(u, s.capacity) === 3 && fill(u, s.capacity) >= 0.25) },
  { name: "four-spots", target: (s) => unitsFor(s.capacity, (u) => shownUnits(u, s.capacity) === 4 && fill(u, s.capacity) >= 0.25) },
  { name: "one-unit", target: () => 1 },
  { name: "empty-full-around", target: () => 0, neighbours: (s) => s.capacity },
  { name: "low-empty-around", target: (s) => unitsFor(s.capacity, (u) => shownUnits(u, s.capacity) >= 1 && shownUnits(u, s.capacity) <= 2 && fill(u, s.capacity) < 0.25), neighbours: () => 0 },
  { name: "misplaced-only", target: () => 1, misplaced: true },
  { name: "full", target: (s) => s.capacity },
  { name: "half", target: (s) => unitsFor(s.capacity, (u) => shownUnits(u, s.capacity) === 6) },
  { name: "full-empty-around", target: (s) => unitsFor(s.capacity, (u) => shownUnits(u, s.capacity) >= 10), neighbours: () => 0 },
];

// Real disagreements across the seeds: the facings and moments the live check would look at.
const starts: { seed: number; sim: ReturnType<typeof runDay>; day: ReturnType<typeof indexDay>; facing: number; t: number }[] = [];
for (const seed of seedArgs.map(Number)) {
  const sim = runDay({ seed, date });
  const files: DayFiles = { store: sim.records.storeLayout.oissstore, date, seed, origin: "browser", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster };
  const day = indexDay(files);
  for (const g of groupDisagreements(disagreementsUpTo(day, 24 * 3600)).filter((g) => g.latest.kind === "availability")) starts.push({ seed, sim, day, facing: g.latest.facing, t: g.latest.t });
}

const cases: Record<string, unknown>[] = [];
const seen = new Set<string>();
let next = 0;
for (const kind of KINDS) {
  let made = 0;
  for (let tries = 0; made < perKind && tries < starts.length; tries++) {
    const s = starts[next++ % starts.length]!;
    const v = s.day.facings[s.facing]!;
    const base = frameTruth(s.sim.ground, v.facing.id, s.t);
    if (!base) continue;
    const truth: FrameTruth = { ...base, rows: base.rows.map((row) => row.map((x) => (x ? { ...x } : x))) };
    const slot = truth.rows[truth.target.row]![truth.target.col]!;
    const units = kind.target!(slot);
    if (units === null) continue;
    slot.units = units;
    delete slot.misplacedGtin;
    if (kind.misplaced) {
      const other = truth.rows.flat().find((x) => x && x.gtin !== slot.gtin);
      if (!other) continue;
      slot.misplacedGtin = other.gtin;
    }
    if (kind.neighbours) {
      let n = 0;
      truth.rows.forEach((row, r) => row.forEach((x, c) => {
        if (x && !(r === truth.target.row && c === truth.target.col)) { x.units = kind.neighbours!(x); delete x.misplacedGtin; n++; }
      }));
      if (!n) continue;
    }
    const png = framePng(frameRects(truth));
    const digest = createHash("sha256").update(png).digest("hex");
    if (seen.has(digest)) continue; // the same picture twice adds nothing
    seen.add(digest);
    const item = s.day.items.get(v.facing.gtin)!;
    const id = cases.length + 1;
    const frame = `frames/amb-${String(id).padStart(3, "0")}.png`;
    const closeUp = `frames/amb-${String(id).padStart(3, "0")}-close-up.png`;
    const close = closeUpRects(truth);
    writeFileSync(join(out, frame), png);
    writeFileSync(join(out, closeUp), framePng(close.rects, close.w, close.h));
    cases.push({ id, kind: kind.name, seed: s.seed, frame, closeUp, time: clock(s.t), item: item.name, category: item.category, units: slot.units, capacity: slot.capacity, shown: shownUnits(slot.units, slot.capacity), expected: frameStatus(slot), prompt: secondLookPrompt({ image: "", item: item.name, category: item.category }) });
    made++;
  }
  console.log(`${kind.name}: ${made}`);
}
const about = `${cases.length} deliberately ambiguous shelf-camera frames, built from real availability disagreements in the OISS demo's simulated store (${date}, seeds ${seedArgs.join(", ")}) with the units on the outlined facing, or its neighbours, set to sit on one of the frame's hard edges. Drawn and judged with the site's frameRects and frameStatus. kind says which edge; three-spots-low and three-spots-in show the same picture with different answers.`;
writeFileSync(join(out, "cases.json"), JSON.stringify({ about, statuses: ["out_of_stock", "low_stock", "in_stock"], cases }, null, 2) + "\n");
console.log(`${cases.length} cases -> ${out}`);
