import assert from "node:assert/strict";
import { test } from "node:test";
import { OPEN_LANE_WAIT_SECONDS, routeTask, runDay } from "@oiss/sim";
import { runTool } from "../src/assistant/tools.ts";
import { indexDay } from "../src/day.ts";
import type { DayFiles } from "../src/load.ts";
import type { OissRecord, StoreProfileData } from "../src/oiss.ts";

// The agents read the OISS 0.3 reference records the simulator writes: change a record, and what they say changes.
const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const files: DayFiles = { store: sim.records.storeLayout.oissstore, date: "2026-11-17", seed: 20261117, origin: "browser", records: sim.records as unknown as DayFiles["records"], itemMaster: sim.itemMaster };
const day = indexDay(files);
const T = 15 * 3600;
const profile = files.records.storeProfiles![0]! as OissRecord<StoreProfileData>;
const withProfile = (change: (p: StoreProfileData) => void) => {
  const p = structuredClone(profile);
  change(p.data);
  return indexDay({ ...files, records: { ...files.records, storeProfiles: [p] } });
};

test("the simulator writes every reference record type, and its StoreProfile says what the demo store's code does", () => {
  const r = files.records;
  assert.equal(r.itemRecords!.length, sim.itemMaster.items.length);
  for (const k of ["prices", "storeProfiles", "feedStatuses", "salesSummaries", "inventory"] as const) assert.ok(r[k]!.length > 0, k);
  const p = profile.data;
  assert.equal(p.rules!.find((x) => x.id === "open-lane")!.threshold, OPEN_LANE_WAIT_SECONDS);
  // Every department routes replenishment to the team the task system uses.
  for (const dept of new Set(sim.itemMaster.items.map((i) => i.department))) assert.equal(p.teams!.find((t) => t.departments?.includes(dept) && t.taskKinds?.includes("replenish"))!.id, routeTask("replenish", dept), dept);
  for (const kind of ["fix_shelf_tag", "review_exception", "open_lane"] as const) assert.equal(p.teams!.find((t) => t.taskKinds?.includes(kind))!.id, routeTask(kind));
});

test("item names and register prices come from Item and Price records, the same as the item master", () => {
  const bare = indexDay({ ...files, itemMaster: { store: files.store, note: "", items: [] } });
  for (const i of sim.itemMaster.items) {
    const got = bare.items.get(i.gtin)!;
    assert.equal(got.name, i.name);
    assert.equal(got.department, i.department);
    assert.deepEqual(got.price, i.price, `${i.name}: the register charges the price in effect`);
    assert.equal(got.promo, i.promo, i.name);
  }
});

test("routing, lane counts and the open-lane rule come from the StoreProfile", () => {
  // Every vendor disagreement names the team its kind of shelf work goes to.
  const routed = (d: typeof day) => (runTool(d, 22 * 3600, "store_insights", "vendor_disagreements", { kind: "availability", limit: 25 }) as Record<string, any>).disagreements[0];
  const row = routed(day);
  const team = profile.data.teams!.find((x) => x.name === row.routedTo)!;
  assert.ok(team, `${row.routedTo} is a StoreProfile team`);
  const renamed = withProfile((p) => (p.teams!.find((x) => x.id === team.id)!.name = "Cold aisle crew"));
  assert.equal(routed(renamed).routedTo, "Cold aisle crew");

  const fe = (d: typeof day) => runTool(d, 18 * 3600, "front_end", "front_end_status", { hours: 1 }) as Record<string, any>;
  assert.equal(fe(day).openLaneRule, profile.data.rules![0]!.description);
  assert.equal(fe(withProfile((p) => (p.checkout!.staffedLanes = 12))).staffedLanesInStore, 12);
  // A threshold no wait reaches means the rule is never met.
  const strict = withProfile((p) => (p.rules![0]!.threshold = 99_999));
  for (const h of [12, 17, 18]) assert.equal((runTool(strict, h * 3600, "front_end", "front_end_status", { hours: 1 }) as Record<string, any>).now?.meetsOpenLaneRule ?? false, false);
});

test("shelf rows carry the item's backroom count, any order due, and units sold today", () => {
  const rows = (runTool(day, T, "availability", "shelf_gaps", { status: "out_of_stock", limit: 25 }) as Record<string, any>).facings as Record<string, any>[];
  assert.ok(rows.every((r) => r.stock && typeof r.stock.backroom === "number" && r.stock.inventoryRecord.startsWith("inv-")));
  assert.ok(rows.some((r) => r.stock.onOrder?.includes("due")), "an item with an empty backroom has an order due");
  assert.ok(rows.some((r) => r.stock.soldToday > 0));
  // A day without the records still answers, with no stock row.
  const old = indexDay({ ...files, records: { ...files.records, inventory: undefined, salesSummaries: undefined } });
  assert.ok(((runTool(old, T, "availability", "shelf_gaps", {}) as Record<string, any>).facings as Record<string, any>[]).every((r) => r.stock === undefined));
});

test("the records agent reads the store, an item and the feeds from reference records, and says when there are none", () => {
  const store = runTool(day, T, "records", "store_reference", { of: "store" }) as Record<string, any>;
  assert.equal(store.record, profile.id);
  assert.equal(store.checkout.staffedLanes, 8);
  const item = runTool(day, T, "records", "store_reference", { of: "item", query: sim.itemMaster.items[0]!.gtin }) as Record<string, any>;
  assert.equal(item.items[0].name, sim.itemMaster.items[0]!.name);
  assert.ok(item.items[0].prices.length >= 1 && item.items[0].inventory);
  const feeds = runTool(day, T, "records", "store_reference", { of: "feeds" }) as Record<string, any>;
  assert.ok(feeds.feeds.some((f: any) => /robot/.test(f.feed)) && feeds.feeds.some((f: any) => /people-counting/.test(f.feed)));
  const none = indexDay({ ...files, records: { ...files.records, storeProfiles: undefined } });
  assert.match((runTool(none, T, "records", "store_reference", { of: "store" }) as Record<string, any>).answer, /no StoreProfile/);
});

test("a price is the one in effect at the time asked: a 2 to 5 PM promotion shows only from 2 to 5 PM", () => {
  // One item, on the shelf all day: $3.99 regular, and a $2.99 promotion in effect from 2 to 5 PM.
  const v = day.facings.find((f) => f.statusObs.length)!;
  const gtin = v.facing.gtin;
  const at = (h: number) => `2026-11-17T${String(h).padStart(2, "0")}:00:00${day.offset}`;
  const price = (id: string, priceType: "regular" | "promotion", amount: number, from: number, to: number) => ({
    ...structuredClone(files.records.prices![0]!),
    id,
    subject: id,
    data: { provenance: { system: "Price file", synthetic: true }, window: { start: at(from), end: at(to) }, gtin, priceType, amount: { amount, currency: "USD" } },
  });
  const others = files.records.prices!.filter((p) => p.data.gtin !== gtin);
  const timed = indexDay({ ...files, records: { ...files.records, prices: [...others, price("price-reg", "regular", 3.99, 0, 23), price("price-promo", "promotion", 2.99, 14, 17)] } });
  const register = (h: number) => (runTool(timed, h * 3600, "availability", "find_item", { query: v.facing.id }) as Record<string, any>).facings[0];
  assert.equal(register(9).priceAtRegister, "$3.99");
  assert.equal(register(9).promo, undefined);
  assert.equal(register(15).priceAtRegister, "$2.99");
  assert.equal(register(15).promo, true);
  assert.equal(register(18).priceAtRegister, "$3.99");
  assert.equal(register(18).promo, undefined);
  // The records agent reads the same prices at the same times.
  const prices = (h: number) => (runTool(timed, h * 3600, "records", "store_reference", { of: "item", query: gtin }) as Record<string, any>).items[0].prices.map((p: any) => `${p.type} ${p.amount.amount}`);
  assert.deepEqual(prices(9), ["regular 3.99"]);
  assert.deepEqual(prices(15), ["regular 3.99", "promotion 2.99"]);
  assert.deepEqual(prices(18), ["regular 3.99"]);
});
