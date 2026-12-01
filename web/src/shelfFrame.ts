import type { Ground } from "@oiss/sim";

/**
 * Synthetic shelf-camera frames. The simulated store has no cameras, so the demo draws what a shelf
 * camera would see from the simulator's own shelf: the facing and its neighbours, each with the units
 * really on the shelf at that moment, not what any vendor reported. A frame is plain rectangles, so the
 * page draws it on a canvas and a test or the live check draws the same picture without a browser.
 */

/** One facing in a frame: what the planogram puts there and what is really on the shelf. */
export interface FrameSlot {
  facing: string;
  gtin: string;
  /** The item someone left on the facing, if a misplaced item is there now. */
  misplacedGtin?: string;
  department: string;
  capacity: number;
  units: number;
}

/** A section of one fixture around a facing, at one moment. */
export interface FrameTruth {
  facing: string;
  fixture: string;
  /** Cooler and freezer doors light the shelf differently from a gondola. */
  kind: string;
  /** Seconds since the store's midnight. */
  t: number;
  /** Shelves top to bottom, each a run of facings left to right; null where the fixture has no facing. */
  rows: (FrameSlot | null)[][];
  /** Where the facing being looked at sits in rows. */
  target: { row: number; col: number };
}

export const FRAME_W = 640;
export const FRAME_H = 360;
const COLS = 5;
const ROWS = 3;
/** Units drawn across and up in each facing: a facing at capacity shows all of them. */
const ACROSS = 4;
const UP = 3;
const SPOTS = ACROSS * UP;

/** The parts of a facing id, such as DA-WALL-S0-F04: its fixture, shelf level and slot. */
export function parseFacing(id: string): { fixture: string; level: number; slot: number } | null {
  const m = /^(.+)-S(\d+)-F(\d+)$/.exec(id);
  return m ? { fixture: m[1]!, level: Number(m[2]), slot: Number(m[3]) } : null;
}

const facingId = (fixture: string, level: number, slot: number) => `${fixture}-S${level}-F${String(slot).padStart(2, "0")}`;

/** The section of the fixture around a facing, as the simulator has it at time t. */
export function frameTruth(g: Ground, facing: string, t: number): FrameTruth | null {
  const at = parseFacing(facing);
  if (!at || !g.catalog.byFacing.has(facing)) return null;
  const fixture = g.layout.fixtures.find((f) => f.id === at.fixture);
  if (!fixture) return null;
  const levels = fixture.levels ?? 1;
  const slots = fixture.slots ?? 1;
  const top = Math.max(0, Math.min(at.level - 1, levels - ROWS));
  const left = Math.max(1, Math.min(at.slot - 2, slots - COLS + 1));
  const rows: (FrameSlot | null)[][] = [];
  for (let level = top; level < Math.min(levels, top + ROWS); level++) {
    const row: (FrameSlot | null)[] = [];
    for (let slot = left; slot < Math.min(slots + 1, left + COLS); slot++) {
      const id = facingId(fixture.id, level, slot);
      const pos = g.catalog.byFacing.get(id);
      const item = pos && g.catalog.byGtin.get(pos.gtin);
      if (!pos || !item) {
        row.push(null);
        continue;
      }
      const misplaced = g.faultsAt(id, t).find((f) => f.kind === "misplaced_item")?.gtin;
      row.push({ facing: id, gtin: pos.gtin, ...(misplaced ? { misplacedGtin: misplaced } : {}), department: item.department, capacity: pos.capacity, units: g.unitsAt(id, t) });
    }
    rows.push(row);
  }
  return { facing, fixture: fixture.id, kind: fixture.kind, t, rows, target: { row: at.level - top, col: at.slot - left } };
}

/** On-shelf availability from units on the shelf, with the same cut-offs the store's shelf readers use. */
export function statusFromUnits(units: number, capacity: number): "out_of_stock" | "low_stock" | "in_stock" {
  const fill = capacity > 0 ? units / capacity : 0;
  if (fill <= 0.025) return "out_of_stock";
  if (fill < 0.25) return "low_stock";
  return "in_stock";
}

/** How many of a facing's spots show a unit: none when it is empty, at least one while any are left. */
export function shownUnits(units: number, capacity: number): number {
  if (units <= 0 || capacity <= 0) return 0;
  return Math.max(1, Math.min(SPOTS, Math.round((units / capacity) * SPOTS)));
}

/** What a facing's frame shows: out of stock only when no unit stands on it, as anyone looking would say. */
export function frameStatus(slot: FrameSlot): "out_of_stock" | "low_stock" | "in_stock" {
  if (shownUnits(slot.units, slot.capacity) === 0) return "out_of_stock";
  return slot.units / slot.capacity < 0.25 ? "low_stock" : "in_stock";
}

export interface FrameRect {
  x: number;
  y: number;
  w: number;
  h: number;
  /** A colour as #rrggbb. */
  fill: string;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function hsl(h: number, s: number, l: number): string {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return `#${[f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** An item's packaging colours: the same item always looks the same. */
export function packColours(gtin: string): { body: string; band: string; cap: string } {
  const h = hash(gtin);
  const hue = h % 360;
  return { body: hsl(hue, 0.55, 0.42 + ((h >>> 9) % 15) / 100), band: hsl((hue + 40) % 360, 0.25, 0.9), cap: hsl((hue + 180) % 360, 0.5, 0.35) };
}

/**
 * The frame as rectangles, back to front: the back of the fixture, the shelves with their price
 * labels, the units on each facing, and a yellow outline around the facing being looked at.
 */
export function frameRects(f: FrameTruth): FrameRect[] {
  const cold = f.kind === "cooler" || f.kind === "freezer";
  const out: FrameRect[] = [{ x: 0, y: 0, w: FRAME_W, h: FRAME_H, fill: cold ? "#1d2a33" : "#2a2622" }];
  const margin = 12;
  const colW = (FRAME_W - margin * 2) / COLS;
  const rowH = (FRAME_H - margin * 2) / ROWS;
  const packW = 22;
  const packH = 24;
  const gapX = (colW - ACROSS * packW) / (ACROSS + 1);
  f.rows.forEach((row, r) => {
    const y0 = Math.round(margin + r * rowH);
    const shelfY = Math.round(y0 + rowH - 16);
    // The back of the fixture, lit from above.
    out.push({ x: margin, y: y0, w: FRAME_W - margin * 2, h: shelfY - y0, fill: cold ? "#33464f" : "#4a423a" });
    row.forEach((slot, c) => {
      const x0 = Math.round(margin + c * colW);
      if (!slot) return;
      const colours = packColours(slot.gtin);
      const shown = shownUnits(slot.units, slot.capacity);
      // Shoppers take from the front, so units go from the top of the stack and the left of the row first.
      for (let k = 0; k < shown; k++) {
        const up = Math.floor(k / ACROSS);
        const across = ACROSS - 1 - (k % ACROSS);
        const x = Math.round(x0 + gapX + across * (packW + gapX));
        const y = shelfY - (up + 1) * (packH + 3);
        const c2 = k === 0 && slot.misplacedGtin ? packColours(slot.misplacedGtin) : colours;
        out.push({ x, y, w: packW, h: packH, fill: c2.body });
        out.push({ x, y: y + 9, w: packW, h: 7, fill: c2.band });
        out.push({ x: x + 6, y: y - 3, w: packW - 12, h: 3, fill: c2.cap });
      }
      // The shelf label under the facing.
      out.push({ x: x0 + Math.round(colW / 2) - 18, y: shelfY + 3, w: 36, h: 10, fill: "#f2f2ee" });
      out.push({ x: x0 + Math.round(colW / 2) - 13, y: shelfY + 6, w: 16, h: 4, fill: "#333333" });
    });
    // The shelf edge.
    out.push({ x: margin, y: shelfY, w: FRAME_W - margin * 2, h: 3, fill: cold ? "#9fb3bf" : "#b8ada0" });
  });
  // The facing being looked at, outlined in yellow.
  const { x, y, w, h } = outlineBox(f);
  const line = 4;
  const yellow = "#ffd400";
  out.push({ x, y, w, h: line, fill: yellow }, { x, y: y + h - line, w, h: line, fill: yellow }, { x, y, w: line, h, fill: yellow }, { x: x + w - line, y, w: line, h, fill: yellow });
  return out;
}

/** Where the yellow outline around the facing being looked at sits in the frame, its line included. */
export function outlineBox(f: FrameTruth): { x: number; y: number; w: number; h: number } {
  const margin = 12;
  const colW = (FRAME_W - margin * 2) / COLS;
  const rowH = (FRAME_H - margin * 2) / ROWS;
  return { x: Math.round(margin + f.target.col * colW) + 1, y: Math.round(margin + f.target.row * rowH) + 2, w: Math.round(colW) - 2, h: Math.round(rowH) - 4 };
}

/** Frame pixels kept around the outline in a close-up, and how much a close-up enlarges them. */
export const CLOSE_UP_MARGIN = 10;
export const CLOSE_UP_SCALE = 3;

/**
 * A close-up of the outlined facing: the frame's rectangles cut to the outline and a little of its
 * neighbours, then enlarged. In a whole frame the facing is about a fifteenth of the picture, and NVIDIA
 * Cosmos judges how full it is far better from a close-up (see secondLookProxy.ts). A shelf camera can
 * crop the same way, since it knows where each facing sits in its view.
 */
export function closeUpRects(f: FrameTruth): { w: number; h: number; rects: FrameRect[] } {
  const b = outlineBox(f);
  const x0 = Math.max(0, b.x - CLOSE_UP_MARGIN);
  const y0 = Math.max(0, b.y - CLOSE_UP_MARGIN);
  const x1 = Math.min(FRAME_W, b.x + b.w + CLOSE_UP_MARGIN);
  const y1 = Math.min(FRAME_H, b.y + b.h + CLOSE_UP_MARGIN);
  const s = CLOSE_UP_SCALE;
  const rects: FrameRect[] = [];
  for (const r of frameRects(f)) {
    const left = Math.max(r.x, x0);
    const top = Math.max(r.y, y0);
    const right = Math.min(r.x + r.w, x1);
    const bottom = Math.min(r.y + r.h, y1);
    if (right > left && bottom > top) rects.push({ x: (left - x0) * s, y: (top - y0) * s, w: (right - left) * s, h: (bottom - top) * s, fill: r.fill });
  }
  return { w: (x1 - x0) * s, h: (y1 - y0) * s, rects };
}
