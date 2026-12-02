import type { DayFiles } from "./load.ts";
import type { FeedStatusData, InventoryData, ItemData, ItemMaster, OissRecord, PriceData, SalesSummaryData, StoreProfileData, TaskKind } from "./oiss.ts";

/**
 * Reading the OISS 0.3 reference records: what each item is and costs (Item, Price), how the store runs
 * (StoreProfile), what each feed covered (FeedStatus), what sold (SalesSummary) and what is in the backroom
 * (Inventory). Where a day has them, the demo and its agents take this from the records instead of from
 * conventions of the demo store; a day without them falls back to those conventions.
 */

const byTime = <R extends { time: string; id: string }>(a: R, b: R) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id);

/**
 * An item master built from Item and Price records: each item's latest Item record, the price the register
 * charges on the day (a promotion or clearance price in effect, else the regular one), and whether a
 * promotion is in effect.
 */
export function itemMasterFrom(store: string, date: string, items: OissRecord<ItemData>[], prices: OissRecord<PriceData>[]): ItemMaster {
  const latest = new Map<string, OissRecord<ItemData>>();
  for (const r of [...items].sort(byTime)) latest.set(r.data.gtin, r);
  const noon = Date.parse(`${date}T12:00:00Z`);
  const onDay = (p: OissRecord<PriceData>) => Date.parse(p.data.window.start) <= noon + 43_200_000 && Date.parse(p.data.window.end) >= noon - 43_200_000;
  const byItem = new Map<string, OissRecord<PriceData>[]>();
  for (const p of [...prices].sort(byTime)) byItem.set(p.data.gtin, [...(byItem.get(p.data.gtin) ?? []), p]);
  return {
    store,
    note: "Built from the store's Item and Price records.",
    items: [...latest.values()].map(({ data: d }) => {
      const ps = byItem.get(d.gtin) ?? [];
      const today = ps.filter(onDay);
      const special = today.filter((p) => p.data.priceType === "promotion" || p.data.priceType === "clearance").at(-1);
      const regular = today.filter((p) => p.data.priceType === "regular").at(-1) ?? ps.filter((p) => p.data.priceType === "regular").at(-1);
      const price = (special ?? regular ?? ps.at(-1))?.data.amount ?? { amount: 0, currency: "USD" };
      return { gtin: d.gtin, name: d.name, department: d.department ?? "", category: d.category ?? d.department ?? "", price, casePack: d.casePack ?? 1, shrinkRisk: "", promo: today.some((p) => p.data.priceType === "promotion") };
    }),
  };
}

/** The item master a day's agents read: from its Item and Price records when it has them, else the one it came with. */
export function itemsOf(files: DayFiles): ItemMaster {
  const r = files.records;
  return r.itemRecords?.length ? itemMasterFrom(files.store, files.date, r.itemRecords, r.prices ?? []) : files.itemMaster;
}

/** The store's StoreProfiles, oldest first: each says how the store runs from when it arrived. */
export const profilesOf = (files: DayFiles): OissRecord<StoreProfileData>[] => [...(files.records.storeProfiles ?? [])].sort(byTime);

/** The StoreProfile in effect at tMs: the latest that had arrived by then. */
export const profileAt = (profiles: OissRecord<StoreProfileData>[], tMs: number): StoreProfileData | undefined => profiles.filter((p) => Date.parse(p.time) <= tMs).at(-1)?.data;

/**
 * The team a StoreProfile gives a kind of task: the team that takes that kind for the item's department or
 * the zone, else one that takes it with no department or zone. Undefined when the profile doesn't say.
 */
export function teamFor(profile: StoreProfileData | undefined, kind: TaskKind, department?: string, zone?: string): { id: string; name: string } | undefined {
  const teams = (profile?.teams ?? []).filter((t) => t.taskKinds?.includes(kind));
  return (
    (department && teams.find((t) => t.departments?.includes(department))) ||
    (zone && teams.find((t) => t.zones?.includes(zone))) ||
    teams.find((t) => !t.departments?.length && !t.zones?.length) ||
    teams.find((t) => t.zones?.length) ||
    undefined
  );
}

/**
 * The price the register charges for an item at a moment (epoch milliseconds): a promotion or clearance price in
 * effect then, else the regular price in effect then. Prices change during a day, as a promotion that runs from
 * 2 to 5 PM does, so this is read at the time asked, never once for the day. Undefined when no Price record of the
 * item is in effect.
 */
export function priceAt(prices: ByItem<PriceData>, gtin: string, tMs: number): { amount: PriceData["amount"]; priceType: PriceData["priceType"]; promo: boolean; record: string } | undefined {
  // Sent by then, and in effect then.
  const inEffect = (prices.get(gtin) ?? []).filter((p) => Date.parse(p.time) <= tMs && Date.parse(p.data.window.start) <= tMs && tMs <= Date.parse(p.data.window.end));
  const special = inEffect.filter((p) => p.data.priceType === "promotion" || p.data.priceType === "clearance").at(-1);
  const chosen = special ?? inEffect.filter((p) => p.data.priceType === "regular").at(-1);
  if (!chosen) return undefined;
  return { amount: chosen.data.amount, priceType: chosen.data.priceType, promo: inEffect.some((p) => p.data.priceType === "promotion"), record: chosen.id };
}

/** One of the store's operating rules, by id, if its StoreProfile gives it. */
export const ruleOf = (profile: StoreProfileData | undefined, id: string) => profile?.rules?.find((r) => r.id === id);

/** Records about one item, ascending by time. */
export type ByItem<D> = Map<string, OissRecord<D>[]>;

export function byItem<D extends { gtin: string }>(records: OissRecord<D>[] | undefined): ByItem<D> {
  const out: ByItem<D> = new Map();
  for (const r of [...(records ?? [])].sort(byTime)) out.set(r.data.gtin, [...(out.get(r.data.gtin) ?? []), r]);
  return out;
}

/** The item's latest Inventory record by store time t (as epoch milliseconds). */
export function inventoryAt(inventory: ByItem<InventoryData>, gtin: string, tMs: number): OissRecord<InventoryData> | undefined {
  return inventory.get(gtin)?.filter((r) => Date.parse(r.time) <= tMs).at(-1);
}

/** Units of the item sold in the SalesSummaries whose window ended by t, and the records they came from. */
export function soldBy(sales: ByItem<SalesSummaryData>, gtin: string, tMs: number): { units: number; records: string[]; through?: string } {
  const done = (sales.get(gtin) ?? []).filter((r) => Date.parse(r.time) <= tMs && Date.parse(r.data.window.end) <= tMs);
  return { units: done.reduce((n, r) => n + r.data.units, 0), records: done.map((r) => r.id), through: done.at(-1)?.data.window.end };
}

/** Each feed's latest FeedStatus by t. */
export function feedsAt(statuses: OissRecord<FeedStatusData>[] | undefined, tMs: number): OissRecord<FeedStatusData>[] {
  const latest = new Map<string, OissRecord<FeedStatusData>>();
  for (const r of [...(statuses ?? [])].sort(byTime)) if (Date.parse(r.time) <= tMs) latest.set(r.subject, r);
  return [...latest.values()];
}
