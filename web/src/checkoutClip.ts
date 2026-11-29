import type { Ground, MockLpAlert } from "@oiss/sim";
import { FRAME_H, FRAME_W, packColours, type FrameRect } from "./shelfFrame.ts";

/**
 * Synthetic checkout clips. The simulated store has no cameras, so the demo draws what the loss prevention
 * vendor's camera would have recorded over a lane: the order really bought, each unit moving from the cart
 * or belt across the scanner to the bagging area, and the units the vendor flagged outlined in yellow. The
 * clip shows what really happened, so a person reviewing it can tell a real exception from a false alert:
 * a unit that is scanned lights the scanner green, and one that goes past unscanned does not.
 */

export type ExceptionKind = "non_scan" | "bottom_of_basket" | "ticket_switching" | "sweethearting";

/** One unit in the order, and what happens to it in the clip. */
export interface ClipUnit {
  gtin: string;
  /** When it crosses the scanner, in seconds since the store's midnight; null when it never leaves the cart. */
  passAt: number | null;
  /** Whether the scanner read it. */
  scanned: boolean;
  /** Whether the vendor flagged it. */
  flagged: boolean;
  /** The item whose price sticker was put on it, when its ticket was switched. */
  switchedTag?: string;
}

/** What a clip shows: one checkout over the 20 seconds the vendor kept. */
export interface ClipTruth {
  alert: string;
  lane: string;
  kind: "staffed" | "self";
  /** The camera's name as burned into the frame. */
  camera: string;
  /** The clip's window, in seconds since the store's midnight. */
  start: number;
  end: number;
  /** When the vendor says the exception happened. */
  event: number;
  exception: ExceptionKind;
  /** Whether the exception really happened, which is what a person reviewing the clip finds. */
  real: boolean;
  /** Whether the shopper brought a cart rather than a basket. */
  cart: boolean;
  units: ClipUnit[];
  /** The calendar day, as YYYY-MM-DD, for the timestamp in the corner. */
  date: string;
}

const KIND_OF: Record<MockLpAlert["alert_code"], ExceptionKind> = { NSCN: "non_scan", BOTB: "bottom_of_basket", TKSW: "ticket_switching", SWHT: "sweethearting" };

/** The vendor alert id in an Evidence record's clip address, such as mock-vendor-b/clips/MVB-20261117-00001.mp4. */
export function alertIdOf(uri: string): string | null {
  return /(MVB-\d{8}-\d{5})\.mp4$/.exec(uri)?.[1] ?? null;
}

/** Most units a clip draws, so a stock-up order still fits on the cart. */
const MAX_UNITS = 36;

/**
 * The clip behind a vendor alert, from the simulator's own checkout: the transaction on that lane at the
 * alert's moment, its units in scan order, and which ones the vendor flagged.
 */
export function clipTruth(g: Ground, alerts: MockLpAlert[], realByAlert: Record<string, boolean>, alertId: string, lane: string, start: number, end: number): ClipTruth | null {
  const alert = alerts.find((a) => a.alert_id === alertId);
  if (!alert) return null;
  // The vendor keeps 15 seconds before the exception and 5 after.
  const event = end - 5;
  const txns = g.transactions.filter((x) => x.lane === lane && x.lines.length > 0 && x.start - 5 <= event && event <= x.end + 5);
  const txn = txns.sort((a, b) => Math.abs((a.start + a.end) / 2 - event) - Math.abs((b.start + b.end) / 2 - event))[0];
  if (!txn) return null;
  const exception = KIND_OF[alert.alert_code];
  const real = realByAlert[alertId] ?? false;
  const flaggedEans = new Set(alert.items.map((i) => i.ean));

  // Every unit in the order, flagged ones first so they survive the cap on a big order.
  const units: ClipUnit[] = [];
  for (const line of txn.lines) {
    const flagged = flaggedEans.has(line.gtin.slice(1));
    // The vendor flags one unit of a line, unless the whole line was let through.
    const flaggedUnits = flagged ? (exception === "sweethearting" || exception === "bottom_of_basket" ? line.qty : 1) : 0;
    for (let k = 0; k < line.qty; k++) units.push({ gtin: line.gtin, passAt: null, scanned: true, flagged: k < flaggedUnits });
  }
  units.sort((a, b) => Number(b.flagged) - Number(a.flagged));
  units.length = Math.min(units.length, MAX_UNITS);
  const flagged = units.filter((u) => u.flagged);
  const rest = units.filter((u) => !u.flagged);

  // What really happened to the flagged units. A false alert is an ordinary scan.
  for (const u of flagged) {
    if (!real) continue;
    if (exception === "non_scan" || exception === "sweethearting") u.scanned = false;
    if (exception === "bottom_of_basket") {
      u.scanned = false;
      u.passAt = null;
    }
    if (exception === "ticket_switching") u.switchedTag = cheaperItem(g, u.gtin);
  }

  // Units cross the scanner evenly between unloading and paying. The flagged ones cross at the vendor's
  // moment, a couple of seconds apart, and the others make way for them.
  const stays = (u: ClipUnit) => real && exception === "bottom_of_basket" && u.flagged;
  const moving = flagged.filter((u) => !stays(u));
  const dur = txn.end - txn.start;
  const s0 = txn.start + Math.min(12, 0.15 * dur);
  const s1 = Math.max(s0 + 1, txn.end - Math.min(20, 0.25 * dur));
  const GAP = 2.6;
  moving.forEach((u, k) => (u.passAt = event + (k - (moving.length - 1) / 2) * GAP));
  const taken = moving.map((u) => u.passAt!);
  const step = (s1 - s0) / Math.max(1, rest.length);
  rest.forEach((u, i) => {
    let at = s0 + (i + 0.5) * step;
    for (const f of taken) if (Math.abs(at - f) < GAP) at = at < f ? f - GAP : f + GAP;
    u.passAt = at;
  });
  const crossing = [...rest, ...moving].sort((a, b) => a.passAt! - b.passAt!);

  const self = txn.kind === "self";
  const count = txn.lines.reduce((a, l) => a + l.qty, 0);
  return {
    alert: alertId,
    lane,
    kind: txn.kind,
    camera: alert.clip.camera,
    start,
    end,
    event,
    exception,
    real,
    cart: count > (self ? 12 : 10) || exception === "bottom_of_basket",
    units: [...crossing, ...flagged.filter(stays)],
    date: g.config.date,
  };
}

/** A cheaper item from the same department, whose sticker a ticket switcher would use. */
function cheaperItem(g: Ground, gtin: string): string {
  const item = g.catalog.byGtin.get(gtin);
  if (!item) return gtin;
  const cheaper = [...g.catalog.byGtin.values()].filter((i) => i.department === item.department && i.price < item.price).sort((a, b) => a.price - b.price);
  return cheaper[0]?.gtin ?? gtin;
}

/** A blurred person seen from above: the vendor blurs people before a clip leaves the store. */
export interface ClipPerson {
  x: number;
  y: number;
  r: number;
}

export interface ClipFrame {
  rects: FrameRect[];
  people: ClipPerson[];
  /** The text burned into the frame: the camera, and the date and time. */
  camera: string;
  stamp: string;
  /** Seconds into the clip. */
  offset: number;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** A unit's size seen from above: the same item is always the same size. */
function packSize(gtin: string): { w: number; h: number } {
  const h = hash(gtin);
  return { w: 22 + (h % 4) * 3, h: 16 + ((h >>> 5) % 3) * 3 };
}

/** h:mm:ss AM, from seconds since midnight. */
export function clockWithSeconds(t: number): string {
  const s = Math.floor(t);
  const h24 = Math.floor(s / 3600) % 24;
  const h = h24 % 12 || 12;
  const m = String(Math.floor(s / 60) % 60).padStart(2, "0");
  const sec = String(s % 60).padStart(2, "0");
  return `${h}:${m}:${sec} ${h24 < 12 ? "AM" : "PM"}`;
}

interface Area {
  x: number;
  y: number;
  w: number;
  h: number;
}

const YELLOW = "#ffd400";

/** Where things are on the lane, seen from the camera above it. */
function layoutOf(kind: "staffed" | "self") {
  if (kind === "staffed") {
    return {
      counter: { x: 30, y: 118, w: 580, h: 100 },
      belt: { x: 48, y: 134, w: 336, h: 68 } as Area | null,
      waiting: { x: 52, y: 138, w: 328, h: 60 },
      scanner: { x: 392, y: 134, w: 52, h: 68 },
      bagging: { x: 454, y: 130, w: 144, h: 76 },
      cart: { x: 70, y: 238, w: 170, h: 84 },
      kiosk: null as Area | null,
      people: [
        { x: 418, y: 62, r: 44 },
        { x: 300, y: 292, r: 48 },
      ],
    };
  }
  return {
    counter: { x: 150, y: 118, w: 460, h: 100 },
    belt: null,
    waiting: { x: 166, y: 134, w: 150, h: 68 },
    scanner: { x: 330, y: 134, w: 56, h: 68 },
    bagging: { x: 400, y: 130, w: 196, h: 76 },
    cart: { x: 24, y: 238, w: 170, h: 84 },
    kiosk: { x: 334, y: 94, w: 48, h: 20 },
    people: [{ x: 300, y: 292, r: 48 }],
  };
}

/** Spots for count units in a grid inside an area, row by row from the left or right, stacking once it is full. */
function grid(area: Area, count: number, fromRight: boolean): { x: number; y: number }[] {
  const cols = Math.max(1, Math.floor(area.w / 32));
  const rows = Math.max(1, Math.floor(area.h / 24));
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < count; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols) % rows;
    // A full area stacks units on top of each other, a little offset.
    const layer = Math.floor(i / (cols * rows));
    const x = fromRight ? area.x + area.w - (c + 1) * 32 + 4 : area.x + c * 32 + 4;
    out.push({ x: x + layer * 3, y: area.y + r * 24 + 3 + layer * 3 });
  }
  return out;
}

/**
 * The frame at store time t, as rectangles back to front: the floor, the counter and belt, the cart, every
 * unit where it is at t, the scanner's light, and yellow outlines around the flagged units.
 */
export function clipFrame(c: ClipTruth, t: number): ClipFrame {
  const L = layoutOf(c.kind);
  const rects: FrameRect[] = [{ x: 0, y: 0, w: FRAME_W, h: FRAME_H, fill: "#2b2c2e" }];
  const add = (x: number, y: number, w: number, h: number, fill: string) => rects.push({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), fill });
  const outline = (a: Area, fill: string, line: number) => {
    add(a.x, a.y, a.w, line, fill);
    add(a.x, a.y + a.h - line, a.w, line, fill);
    add(a.x, a.y, line, a.h, fill);
    add(a.x + a.w - line, a.y, line, a.h, fill);
  };

  // Floor tiles, then the counter.
  for (let x = 0; x < FRAME_W; x += 80) add(x, 0, 1, FRAME_H, "#333538");
  for (let y = 0; y < FRAME_H; y += 80) add(0, y, FRAME_W, 1, "#333538");
  add(L.counter.x, L.counter.y, L.counter.w, L.counter.h, "#77736c");
  if (L.belt) {
    add(L.belt.x, L.belt.y, L.belt.w, L.belt.h, "#17181a");
    // The belt's seams move toward the scanner while it runs.
    const shift = Math.round((t * 18) % 28);
    for (let x = L.belt.x + shift; x < L.belt.x + L.belt.w; x += 28) add(x, L.belt.y, 2, L.belt.h, "#26282b");
  } else {
    add(L.waiting.x - 4, L.waiting.y - 4, L.waiting.w + 8, L.waiting.h + 8, "#5f5b55");
  }
  add(L.scanner.x, L.scanner.y, L.scanner.w, L.scanner.h, "#1d3442");
  add(L.scanner.x + 6, L.scanner.y + 8, L.scanner.w - 12, L.scanner.h - 16, "#25475a");
  add(L.bagging.x, L.bagging.y, L.bagging.w, L.bagging.h, "#615d56");
  // Open bags in the bagging area.
  const bagW = Math.floor((L.bagging.w - 12) / 2);
  for (let b = 0; b < 2; b++) outline({ x: L.bagging.x + 4 + b * (bagW + 4), y: L.bagging.y + 4, w: bagW, h: L.bagging.h - 8 }, "#d8d4cb", 2);
  if (L.kiosk) add(L.kiosk.x, L.kiosk.y, L.kiosk.w, L.kiosk.h, "#2f6fae");

  // The cart, or a basket set down where the shopper unloads.
  const cartArea = L.cart;
  if (!c.cart) {
    outline({ x: L.waiting.x - 2, y: L.waiting.y - 2, w: L.waiting.w + 4, h: L.waiting.h + 4 }, "#b5473a", 3);
    add(L.waiting.x + L.waiting.w / 2 - 30, L.waiting.y - 8, 60, 4, "#b5473a");
  }
  if (c.cart) {
    add(cartArea.x, cartArea.y, cartArea.w, cartArea.h, "#3a3d41");
    outline(cartArea, "#a9aeb3", 3);
    for (let x = cartArea.x + 14; x < cartArea.x + cartArea.w; x += 14) add(x, cartArea.y, 1, cartArea.h, "#55595e");
    add(cartArea.x + cartArea.w, cartArea.y + 10, 12, 4, "#a9aeb3");
    add(cartArea.x + cartArea.w + 10, cartArea.y + 10, 4, cartArea.h - 20, "#a9aeb3");
    // The rack under the basket, which shows below it from this angle.
    add(cartArea.x + 8, cartArea.y + cartArea.h + 4, cartArea.w - 16, 22, "#34373b");
    outline({ x: cartArea.x + 8, y: cartArea.y + cartArea.h + 4, w: cartArea.w - 16, h: 22 }, "#8b9096", 2);
  }

  // Where each unit is at t.
  const pending = c.units.filter((u) => u.passAt !== null && t < u.passAt - 1.2);
  const crossing = c.units.filter((u) => u.passAt !== null && t >= u.passAt - 1.2 && t <= u.passAt + 1.2);
  const done = c.units.filter((u) => u.passAt !== null && t > u.passAt + 1.2).sort((a, b) => a.passAt! - b.passAt!);
  const stays = c.units.filter((u) => u.passAt === null);

  const placed: { u: ClipUnit; x: number; y: number }[] = [];
  // The next units wait on the belt or the station's shelf, nearest the scanner first; the rest stay in the cart.
  // A basket's units all sit there, stacked when they don't fit.
  const ordered = [...pending].sort((a, b) => a.passAt! - b.passAt!);
  const room = c.cart ? Math.floor(L.waiting.w / 32) * Math.floor(L.waiting.h / 24) : ordered.length;
  const waiting = ordered.slice(0, room);
  grid(L.waiting, waiting.length, true).forEach((p, i) => placed.push({ u: waiting[i]!, ...p }));
  const inCart = ordered.slice(room);
  grid({ x: cartArea.x + 4, y: cartArea.y + 4, w: cartArea.w - 8, h: cartArea.h - 8 }, inCart.length, false).forEach((p, i) => placed.push({ u: inCart[i]!, ...p }));
  // Units crossing the scanner slide across it.
  for (const u of crossing) {
    const k = (t - (u.passAt! - 1.2)) / 2.4;
    const size = packSize(u.gtin);
    const x = L.scanner.x - size.w + k * (L.scanner.w + size.w);
    placed.push({ u, x, y: L.scanner.y + L.scanner.h / 2 - size.h / 2 + ((hash(u.gtin) >>> 3) % 9) - 4 });
  }
  grid({ x: L.bagging.x + 6, y: L.bagging.y + 6, w: L.bagging.w - 12, h: L.bagging.h - 12 }, done.length, false).forEach((p, i) => placed.push({ u: done[i]!, ...p }));
  // Units left on the rack under the cart.
  stays.forEach((u, i) => placed.push({ u, x: cartArea.x + 16 + i * 34, y: cartArea.y + cartArea.h + 7 }));

  for (const { u, x, y } of placed) {
    const size = packSize(u.gtin);
    const colours = packColours(u.gtin);
    add(x, y, size.w, size.h, colours.body);
    add(x + 4, y + 4, size.w - 8, Math.max(3, size.h / 3), colours.band);
    if (u.switchedTag) {
      // Another item's price sticker over the barcode.
      const tag = packColours(u.switchedTag);
      add(x + size.w - 11, y + size.h - 9, 9, 7, "#f4f1ea");
      add(x + size.w - 10, y + size.h - 6, 7, 2, tag.body);
    }
    if (u.flagged) outline({ x: x - 4, y: y - 4, w: size.w + 8, h: size.h + 8 }, YELLOW, 3);
  }

  // The scanner's light: green for a moment when it reads a unit.
  const beep = crossing.some((u) => u.scanned && Math.abs(t - u.passAt!) < 0.45);
  add(L.scanner.x + L.scanner.w / 2 - 8, L.scanner.y - 10, 16, 6, beep ? "#3ee06b" : "#5a2626");

  return {
    rects,
    people: L.people,
    camera: c.camera,
    stamp: `${c.date} ${clockWithSeconds(t)}`,
    offset: Math.max(0, Math.min(c.end - c.start, t - c.start)),
  };
}
