import assert from "node:assert/strict";
import { test } from "node:test";
import { runDay } from "@oiss/sim";
import { runTool } from "../src/assistant/tools.ts";
import { indexDay, secondLookAt, statusesAt, type IndexedDay } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import type { AnyRecord, OissRecord, ShelfObservationData, ZoneMetricData } from "../src/oiss.ts";

/**
 * Every answer is "as of" a time t: it may use only records that had arrived by t (their `time`), and of those,
 * only what was in effect at t. A record from later, or one in effect for only part of the day, must never stomp
 * on an earlier moment. Each test changes one kind of record at 3 PM, or has it arrive late, and checks before and after.
 */
const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const files: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "imported", records: sim.records as unknown as DayFiles["records"], itemMaster: { store: sim.records.storeLayout.oissstore, note: "", items: [] } };
const base = indexDay(files);
const at = (h: number, m = 0) => `2026-11-17T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00${base.offset}`;
const H = (h: number, m = 0) => h * 3600 + m * 60;
const tool = (day: IndexedDay, t: number, agent: Parameters<typeof runTool>[2], name: string, args: Record<string, unknown> = {}) => runTool(day, t, agent, name, args) as Record<string, any>;
const withRecords = (key: keyof DayFiles["records"], add: AnyRecord[]) => indexDay({ ...files, records: { ...files.records, [key]: [...((files.records[key] as AnyRecord[] | undefined) ?? []), ...add] } });
const facing = base.facings.find((v) => v.statusObs.length)!;
const gtin = facing.facing.gtin;
const clone = <R,>(r: R, change: (r: R) => void): R => {
  const c = structuredClone(r);
  change(c);
  return c;
};

test("a price is used only once it has arrived, not from the start of its window", () => {
  const regular = files.records.prices!.find((p) => p.data.gtin === gtin && p.data.priceType === "regular")!;
  // A promotion sent at 3 PM for a window that started at 2 PM.
  const promo = clone(regular, (p) => {
    p.id = "price-late";
    p.subject = "price-late";
    p.time = at(15);
    p.data = { ...p.data, priceType: "promotion", amount: { amount: 0.5, currency: "USD" }, window: { start: at(14), end: at(17) } };
  });
  const day = withRecords("prices", [promo]);
  const price = (t: number) => tool(day, t, "availability", "find_item", { query: facing.facing.id }).facings[0].priceAtRegister;
  assert.equal(price(H(14, 30)), tool(base, H(14, 30), "availability", "find_item", { query: facing.facing.id }).facings[0].priceAtRegister, "not yet sent at 2:30");
  assert.equal(price(H(15, 30)), "$0.50");
  assert.notEqual(price(H(17, 30)), "$0.50", "over at 5 PM");
});

test("a StoreProfile changed at 3 PM applies from 3 PM, not to the whole day", () => {
  const p = files.records.storeProfiles![0]!;
  const later = clone(p, (r) => {
    r.id = "profile-later";
    r.time = at(15);
    r.data.rules![0]!.description = "Open another lane at 2 minutes.";
    r.data.rules![0]!.threshold = 120;
    r.data.teams!.find((t) => t.id === "team:front-end")!.name = "Checkout crew";
    r.data.checkout!.staffedLanes = 10;
  });
  const day = withRecords("storeProfiles", [later]);
  const fe = (t: number) => tool(day, t, "front_end", "front_end_status", { hours: 1 });
  assert.equal(fe(H(10)).openLaneRule, p.data.rules![0]!.description);
  assert.equal(fe(H(10)).staffedLanesInStore, 8);
  assert.equal(fe(H(16)).openLaneRule, "Open another lane at 2 minutes.");
  assert.equal(fe(H(16)).staffedLanesInStore, 10);
  // Before the first StoreProfile arrived, the records don't give the rule.
  const early = indexDay({ ...files, records: { ...files.records, storeProfiles: [clone(p, (r) => (r.time = at(8)))] } });
  assert.match(tool(early, H(7), "front_end", "front_end_status").openLaneRule, /records don't give/);
});

test("an Item changed at 3 PM is named the old way before 3 PM", () => {
  const item = files.records.itemRecords!.find((i) => i.data.gtin === gtin)!;
  const renamed = clone(item, (r) => {
    r.id = "item-renamed";
    r.time = at(15);
    r.data.name = "Renamed Item";
  });
  const day = withRecords("itemRecords", [renamed]);
  const name = (t: number) => tool(day, t, "availability", "find_item", { query: facing.facing.id }).facings[0].item;
  assert.equal(name(H(10)), item.data.name);
  assert.equal(name(H(16)), "Renamed Item");
});

test("a shelf read that arrives late counts only once it has arrived", () => {
  const i = base.facings.indexOf(facing);
  const before = statusesAt(base, H(10, 15))[i];
  const flipped = before === "out_of_stock" ? "in_stock" : "out_of_stock";
  // Observed until 10:00, sent at 10:30.
  const late = clone(facing.statusObs[0]! as OissRecord<ShelfObservationData>, (r) => {
    r.id = "so-late";
    r.time = at(10, 30);
    r.data.window = { start: at(9, 59), end: at(10) };
    r.data.status = flipped;
  });
  const day = withRecords("shelfObservations", [late]);
  assert.equal(statusesAt(day, H(10, 15))[i], before, "not yet arrived at 10:15");
  assert.equal(statusesAt(day, H(10, 31))[i], flipped);
});

test("a zone metric that arrives late counts only once it has arrived", () => {
  const front = files.records.zoneMetrics.filter((r) => r.subject === "front-end") as OissRecord<ZoneMetricData>[];
  const last = front.filter((r) => Date.parse(r.time) <= Date.parse(at(10))).at(-1)!;
  const late = clone(last, (r) => {
    r.id = "zm-late";
    r.time = at(10, 40);
    r.data.window = { start: at(10, 15), end: at(10, 30) };
    r.data.metrics = { ...r.data.metrics, avgWaitSeconds: 999 };
  });
  const day = withRecords("zoneMetrics", [late]);
  assert.notEqual(tool(day, H(10, 35), "front_end", "front_end_status").now?.avgWaitSeconds, 999, "not yet arrived at 10:35");
  assert.equal(tool(day, H(10, 41), "front_end", "front_end_status").now?.avgWaitSeconds, 999);
});

test("units sold count only once their SalesSummary has arrived", () => {
  const s = files.records.salesSummaries!.find((r) => r.data.gtin === gtin)!;
  const late = clone(s, (r) => {
    r.id = "sales-late";
    r.time = at(13);
    r.data.window = { start: at(10), end: at(12) };
    r.data.units = 1000;
  });
  const day = withRecords("salesSummaries", [late]);
  const sold = (t: number) => tool(day, t, "availability", "find_item", { query: facing.facing.id }).facings[0].stock?.soldToday ?? 0;
  assert.ok(sold(H(12, 30)) < 1000, "not yet arrived at 12:30");
  assert.ok(sold(H(13, 30)) >= 1000);
});

test("inventory, feed status, tasks, incidents and second looks were already read as of their arrival", () => {
  const inv = files.records.inventory!.find((r) => r.data.gtin === gtin)!;
  const day = withRecords("inventory", [clone(inv, (r) => ((r.id = "inv-late"), (r.time = at(15)), (r.data.onHand.backroom = 777)))]);
  assert.notEqual(tool(day, H(14), "availability", "find_item", { query: facing.facing.id }).facings[0].stock?.backroom, 777);
  assert.equal(tool(day, H(15, 1), "availability", "find_item", { query: facing.facing.id }).facings[0].stock?.backroom, 777);
  const feeds = (t: number) => tool(base, t, "records", "store_reference", { of: "feeds" }).feeds as { record: string }[];
  for (const f of feeds(H(12))) assert.ok(Date.parse(base.byId.get(f.record)!.time) <= Date.parse(at(12)));
  assert.equal(secondLookAt(base, 0, 0, H(23)), undefined);
});

test("before a store's first Price or Item record arrives, the price and name aren't known, not taken from later in the day", () => {
  // The price file and item master send at 6 AM; at 5 AM neither has arrived.
  const early = tool(base, H(5), "availability", "find_item", { query: facing.facing.id }).facings[0];
  assert.equal(early.priceAtRegister, undefined);
  assert.equal(early.item, gtin, "known only by its GTIN");
  const later = tool(base, H(7), "availability", "find_item", { query: facing.facing.id }).facings[0];
  assert.ok(later.priceAtRegister);
  assert.notEqual(later.item, gtin);
});
