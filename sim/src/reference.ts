/**
 * The store's reference data as OISS 0.3 records: what each item is and costs, how the store runs, what
 * the robot and people counting covered, what sold, and what is in the backroom. Each comes from the system
 * a retailer would get it from, so the agents can read it from records instead of having it written into
 * their code (see docs/rfc/reference-records.md).
 *
 * - Item and Price, from the item master and price file, before the store opens. Promotion items get a
 *   promotion price for the week and a regular price.
 * - StoreProfile, from store operations: opening hours, the teams the task system routes work to, the
 *   checkout lanes, and the open-lane rule the task system applies.
 * - FeedStatus, from the integration layer: for each robot mission, which zones and fixtures it read and how
 *   much of its route; for each hour, which zones people counting covered.
 * - SalesSummary, from the POS: each item's units and sales every three hours, from the day's transactions.
 * - Inventory, from the inventory system: each item's backroom count before opening, again each time an
 *   associate takes units from the backroom, and an order due the next morning for items with none.
 *   The count is the system's, so phantom inventory shows as stock the backroom doesn't really have.
 */
import type { MockShelfScanMission } from "../../adapters/src/mock-shelf-scan.ts";
import { BRANDS } from "./catalog.ts";
import type { Department } from "./layout.ts";
import { CLOSE, OPEN, type Ground } from "./model.ts";
import { byTime, idMaker, type OissRecord, record } from "./records.ts";
import { OPEN_LANE_WAIT_SECONDS, TEAM } from "./tasks.ts";
import { hours } from "./time.ts";

export interface ReferenceRecords {
  itemRecords: OissRecord[];
  prices: OissRecord[];
  storeProfiles: OissRecord[];
  feedStatuses: OissRecord[];
  salesSummaries: OissRecord[];
  inventory: OissRecord[];
}

/** Each SalesSummary covers three hours: fine enough to tell a fast seller, small enough for a page to load. */
const SALES_WINDOW = 3 * 3600;
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const round2 = (n: number) => Math.round(n * 100) / 100;
/** A regular price above a promotion price, ending in .99 or .49 the way shelf prices do. */
const regularAbove = (promo: number) => {
  const r = promo * 1.25;
  return round2(Math.floor(r) + (r % 1 < 0.5 ? 0.49 : 0.99));
};

/** A calendar date some days from another, as YYYY-MM-DD. */
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function referenceRecords(g: Ground, shelfObservations: OissRecord[], zoneMetrics: OissRecord[], missions: MockShelfScanMission[]): ReferenceRecords {
  const store = g.layout.store.id;
  const date = g.config.date;
  const { iso, offset } = g.clock;
  const before = iso(hours(6));
  const at = (d: string, time: string) => `${d}T${time}${offset}`;
  const synthetic = { synthetic: true } as const;

  // ---- Item and Price ----
  const itemId = idMaker("item", date);
  const priceId = idMaker("price", date);
  const itemRecords: OissRecord[] = [];
  const prices: OissRecord[] = [];
  const weekday = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7;
  const weekStart = addDays(date, -weekday);
  for (const item of g.catalog.items) {
    const brand = BRANDS.find((b) => item.name.startsWith(`${b} `));
    itemRecords.push(
      record("Item", {
        id: itemId(),
        source: `urn:oiss:${store}:item-master`,
        time: before,
        subject: item.gtin,
        store,
        privacy: "operational",
        data: {
          provenance: { system: "Demo Grocery item master", sourceKind: "item_master", ...synthetic },
          gtin: item.gtin,
          name: item.name,
          ...(brand ? { brand } : {}),
          department: item.department,
          category: item.category,
          casePack: item.casePack,
          active: true,
        },
      }),
    );
    const price = (kind: "regular" | "promotion", amount: number, window: { start: string; end: string }) =>
      record("Price", {
        id: priceId(),
        source: `urn:oiss:${store}:price-file`,
        time: before,
        subject: `price-${item.gtin}-${kind}`,
        store,
        privacy: "operational",
        data: {
          provenance: { system: "Demo Grocery price file", sourceKind: "price_file", ...synthetic },
          window,
          gtin: item.gtin,
          priceType: kind,
          amount: { amount: amount, currency: "USD" },
          ...(kind === "promotion" ? { promotion: { id: `promo-${weekStart.replaceAll("-", "")}`, name: "Holiday favorites" } } : {}),
        },
      });
    // The register charges item.price: the promotion price for a promoted item, otherwise the regular one.
    const today = { start: at(date, "00:00:00"), end: at(date, "23:59:59") };
    if (item.promo) {
      prices.push(price("regular", regularAbove(item.price), today));
      prices.push(price("promotion", item.price, { start: at(weekStart, "00:00:00"), end: at(addDays(weekStart, 6), "23:59:59") }));
    } else prices.push(price("regular", item.price, today));
  }

  // ---- StoreProfile ----
  const departments = [...new Set(g.catalog.items.map((i) => i.department))].sort();
  const grocery = departments.filter((d) => !TEAM[d as Department]);
  const team = (id: string, name: string, more: Record<string, unknown>) => ({ id, name, ...more });
  const open = `${String(Math.floor(OPEN / 3600)).padStart(2, "0")}:00`;
  const close = `${String(Math.floor(CLOSE / 3600)).padStart(2, "0")}:00`;
  const staffed = g.layout.lanes.filter((l) => l.kind === "staffed").length;
  const storeProfiles = [
    record("StoreProfile", {
      id: idMaker("profile", date)(),
      source: `urn:oiss:${store}:store-operations`,
      time: before,
      subject: store,
      store,
      privacy: "operational",
      data: {
        provenance: { system: "Demo Grocery store operations", sourceKind: "store_operations", ...synthetic },
        hours: WEEKDAYS.map((day) => ({ day, open, close })),
        teams: [
          ...Object.entries(TEAM).map(([dept, id]) => team(id!, `${dept === "meat_and_seafood" ? "Meat" : dept[0]!.toUpperCase() + dept.slice(1)} team`, { departments: [dept], taskKinds: ["replenish", "go_back"] })),
          team("team:grocery", "Grocery team", { departments: grocery, taskKinds: ["replenish", "go_back"] }),
          team("team:price-integrity", "Price integrity team", { taskKinds: ["fix_shelf_tag"] }),
          team("team:asset-protection", "Asset protection team", { taskKinds: ["review_exception"] }),
          team("team:front-end", "Front end team", { zones: ["front-end", "self-checkout"], taskKinds: ["open_lane"] }),
        ],
        checkout: { staffedLanes: staffed, selfCheckoutStations: g.layout.selfCheckoutStations },
        rules: [
          {
            id: "open-lane",
            description: `Open another staffed lane when the average wait at the staffed lanes reaches ${OPEN_LANE_WAIT_SECONDS / 60} minutes and a staffed lane is closed.`,
            metric: "avgWaitSeconds",
            comparator: ">=",
            threshold: OPEN_LANE_WAIT_SECONDS,
            unit: "s",
          },
        ],
      },
    }),
  ];

  // ---- FeedStatus ----
  const feedId = idMaker("feed", date);
  const feedStatuses: OissRecord[] = [];
  const locOf = (r: OissRecord) => (r.data as { location: { zone: string; fixture?: string; facing?: string } }).location;
  const robotReads = shelfObservations.filter((r) => r.source.endsWith(":robot-1"));
  const robotFacings = new Set(robotReads.map((r) => locOf(r).facing));
  const robotProvenance = robotReads[0] && (robotReads[0].data as { provenance: Record<string, unknown> }).provenance;
  for (const m of missions) {
    const start = Date.parse(m.started_at);
    const end = Date.parse(m.ended_at);
    const reads = robotReads.filter((r) => {
      const t = Date.parse(r.time);
      return t >= start && t <= end;
    });
    if (!reads.length || !robotProvenance) continue;
    const facings = new Set(reads.map((r) => locOf(r).facing));
    const completeness = round2(facings.size / robotFacings.size);
    const endIso = reads.at(-1)!.time;
    feedStatuses.push(
      record("FeedStatus", {
        id: feedId(),
        source: robotReads[0]!.source,
        time: endIso,
        subject: robotReads[0]!.source,
        store,
        privacy: "operational",
        data: {
          provenance: robotProvenance,
          window: { start: reads[0]!.time, end: endIso },
          state: completeness >= 0.95 ? "ok" : "partial",
          recordTypes: ["oiss.ShelfObservation"],
          coverage: { zones: [...new Set(reads.map((r) => locOf(r).zone))].sort(), fixtures: [...new Set(reads.map((r) => locOf(r).fixture!))].sort(), completeness },
        },
      }),
    );
  }
  const counted = zoneMetrics.filter((r) => (r.data as { provenance: { system: string } }).provenance.system === "Mock people-counting system");
  const countedZones = new Set(counted.map((r) => locOf(r).zone));
  if (counted.length)
    for (let h = OPEN; h < CLOSE; h += 3600) {
      const from = iso(h);
      const to = iso(h + 3600 - 1);
      const inHour = counted.filter((r) => r.time > from && r.time <= iso(h + 3600 >= 86_400 ? 86_399 : h + 3600));
      const zones = [...new Set(inHour.map((r) => locOf(r).zone))].sort();
      const completeness = round2(zones.length / countedZones.size);
      feedStatuses.push(
        record("FeedStatus", {
          id: feedId(),
          source: counted[0]!.source,
          time: iso(h + 3600),
          subject: counted[0]!.source,
          store,
          privacy: "operational",
          data: {
            provenance: (counted[0]!.data as { provenance: Record<string, unknown> }).provenance,
            window: { start: from, end: to },
            state: !zones.length ? "down" : completeness >= 0.95 ? "ok" : "partial",
            recordTypes: ["oiss.ZoneMetric"],
            coverage: { zones, completeness },
          },
        }),
      );
    }

  // ---- SalesSummary ----
  const salesId = idMaker("sales", date);
  const salesSummaries: OissRecord[] = [];
  const priceOf = new Map(g.catalog.items.map((i) => [i.gtin, i.price]));
  for (let h = OPEN; h < g.end; h += SALES_WINDOW) {
    const sold = new Map<string, number>();
    for (const t of g.transactions) if (t.end >= h && t.end < h + SALES_WINDOW) for (const l of t.lines) sold.set(l.gtin, (sold.get(l.gtin) ?? 0) + l.qty);
    const end = Math.min(h + SALES_WINDOW, 86_399);
    for (const [gtin, units] of [...sold].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
      salesSummaries.push(
        record("SalesSummary", {
          id: salesId(),
          source: `urn:oiss:${store}:pos`,
          time: iso(end),
          subject: gtin,
          store,
          privacy: "aggregate",
          data: { provenance: { system: "Demo Grocery POS", sourceKind: "point_of_sale", ...synthetic }, window: { start: iso(h), end: iso(end) }, gtin, units, sales: { amount: round2(units * priceOf.get(gtin)!), currency: "USD" } },
        }),
      );
  }

  // ---- Inventory ----
  const invId = idMaker("inv", date);
  const inventory: OissRecord[] = [];
  const gtinAt = new Map(g.catalog.planogram.map((p) => [p.facing, p.gtin]));
  const casePack = new Map(g.catalog.items.map((i) => [i.gtin, i.casePack]));
  const counts = new Map<string, number>();
  for (const [facing, units] of g.backroomStart) counts.set(gtinAt.get(facing)!, (counts.get(gtinAt.get(facing)!) ?? 0) + units);
  // Items with nothing in the backroom have a store order due when the store opens tomorrow.
  const ordered = new Set([...counts].filter(([, n]) => n === 0).map(([gtin]) => gtin));
  const inv = (gtin: string, time: string) =>
    record("Inventory", {
      id: invId(),
      source: `urn:oiss:${store}:inventory`,
      time,
      subject: gtin,
      store,
      privacy: "operational",
      data: {
        provenance: { system: "Demo Grocery inventory", sourceKind: "inventory", ...synthetic },
        gtin,
        onHand: { backroom: counts.get(gtin)! },
        ...(ordered.has(gtin) ? { onOrder: [{ units: casePack.get(gtin)! * 2, due: at(addDays(date, 1), "06:00:00") }] } : {}),
      },
    });
  for (const gtin of [...counts.keys()].sort()) inventory.push(inv(gtin, before));
  for (const w of g.recoveryWork) {
    if (w.units <= 0) continue;
    const gtin = gtinAt.get(w.facing)!;
    counts.set(gtin, Math.max(0, counts.get(gtin)! - w.units));
    if (w.t + 60 < 86_400) inventory.push(inv(gtin, iso(w.t + 60)));
  }

  return { itemRecords, prices, storeProfiles, feedStatuses: feedStatuses.sort(byTime), salesSummaries, inventory: inventory.sort(byTime) };
}
