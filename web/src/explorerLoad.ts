import type { DayFiles } from "./load.ts";
import { allRecords, RECORD_LISTS, type AnyRecord, type DayRecords, type ItemData, type ItemMaster, type OissRecord, type PriceData, type StoreLayoutData } from "./oiss.ts";
import type { Problem } from "./recordCheck.ts";
import { canRead } from "./versions.ts";

/**
 * Reading OISS records for the Explorer: a day folder in the usual layout (store-layout.json, one .jsonl file per
 * record type, and optionally manifest.json and an item-master.json such as the store simulator writes), several
 * day folders at once, or records pasted or dropped on their own. Nothing leaves the browser.
 *
 * Reading is lenient: every OISS record is kept and listed, whatever is wrong with it. What isn't read, and why, is
 * said in full: lines that aren't JSON, values that aren't records, repeated ids, and records the agents leave out
 * (a type or OISS version they can't read, another store). Each record's own problems, against its version's
 * schemas and the spec's rules, are kept by id. Records are sorted by their own type and store, not by the file
 * they came in, and grouped into days by store and local date, one day at a time.
 */

/** One file or one paste, by name: a path such as "demo-001/2026-11-17/zone-metrics.jsonl", or "pasted". */
export interface LoadedText {
  name: string;
  text: string;
}

/** Records or lines that weren't read, or that the agents leave out, all for one reason. */
export interface Unread {
  reason: "not-json" | "not-a-record" | "repeated-id" | "unknown-type" | "unknown-version" | "other-store";
  /** What happened, in a sentence. */
  message: string;
  count: number;
  /** The records concerned, when they are records: listed, and shown when asked for. */
  ids?: string[];
  /** For what isn't a record: where it is and the start of it. */
  samples?: string[];
}

/** A store's day among what was loaded. */
export interface LoadedDay {
  key: string;
  store: string;
  date: string;
  /** Records on that day, the StoreLayout not counted. */
  records: number;
}

export interface ExplorerData {
  /** What the agents and the record inspector read: there whenever the chosen day has a StoreLayout. */
  files?: DayFiles;
  /** The chosen day's records, its StoreLayout included and whatever the agents leave out, oldest first. */
  records: AnyRecord[];
  /** Records of types the Explorer lists but doesn't index, such as a vendor's own record type. */
  other: AnyRecord[];
  /** Each file read and how many records it held. */
  sources: { name: string; records: number }[];
  /** What is wrong with files as a whole, such as one that doesn't match its manifest. */
  problems: string[];
  /** What wasn't read or is left out, and why. */
  unread: Unread[];
  /** Each record's problems against its schemas and the spec's rules, by id. Empty when nothing was checked. */
  issues: Map<string, Problem[]>;
  /** Things worth knowing that aren't wrong, such as a day without an item master. */
  notes: string[];
  /** Every store day loaded, most records first, and the one shown. */
  days: LoadedDay[];
  day?: string;
}

export interface ReadOptions {
  /** Checks a record against its version's schemas and the spec's rules (recordCheck.ts). */
  check?: (record: unknown) => Problem[];
  /** The day to show, by key ("store|date"); the day with the most records when absent. */
  day?: string;
}

/** Where each OISS record type goes in a day. */
const TYPE_LIST: Record<string, Exclude<keyof DayRecords, "storeLayout">> = RECORD_LISTS;
const LAYOUT = "oiss.StoreLayout";

const baseName = (name: string) => name.split(/[\\/]/).pop() ?? name;
const byTime = (a: AnyRecord, b: AnyRecord) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id);
/** A record's local calendar date, from its own timestamp: "2026-11-17". */
const dateOf = (r: AnyRecord) => /^\d{4}-\d{2}-\d{2}/.exec(r.time)?.[0] ?? "";
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Whether a value has an OISS record's envelope: enough to list it and read its type. */
export function isRecord(v: unknown): v is AnyRecord {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return typeof r.id === "string" && typeof r.type === "string" && typeof r.time === "string" && typeof r.specversion === "string" && !!r.data && typeof r.data === "object";
}

interface Manifest {
  store?: string;
  date?: string;
  files: Record<string, { records?: number; sha256?: string }>;
}
const isManifest = (v: unknown): v is Manifest => !!v && typeof v === "object" && !!(v as Manifest).files && typeof (v as Manifest).files === "object" && !Array.isArray((v as Manifest).files);
const isItemMaster = (v: unknown): v is ItemMaster => !!v && typeof v === "object" && Array.isArray((v as ItemMaster).items) && (v as ItemMaster).items.every((i) => i && typeof i.gtin === "string");
const isDayIndex = (v: unknown) => !!v && typeof v === "object" && Array.isArray((v as { days?: unknown }).days);

/**
 * The JSON values in one text: a JSON array of values, one JSON value, or JSON Lines (one value per line, blank
 * lines skipped). A line that isn't JSON is reported by its number and the rest are still read.
 */
export function parseValues(name: string, text: string): { values: unknown[]; problems: string[]; badLines: number[] } {
  const body = text.replace(/^﻿/, "").trim();
  if (!body) return { values: [], problems: [], badLines: [] };
  try {
    const whole = JSON.parse(body) as unknown;
    return { values: Array.isArray(whole) ? whole : [whole], problems: [], badLines: [] };
  } catch {
    // Not one JSON value: read it as JSON Lines.
  }
  const values: unknown[] = [];
  const problems: string[] = [];
  const badLines: number[] = [];
  body.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    try {
      values.push(JSON.parse(line));
    } catch (err) {
      badLines.push(i + 1);
      problems.push(`${name}, line ${i + 1}: not JSON (${err instanceof Error ? err.message.replace(/ in JSON at position.*$/, "") : String(err)}).`);
    }
  });
  return { values, problems, badLines };
}

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A StoreLayout with the optional lists it left out read as empty, as a lenient reader takes them. */
export function readableLayout(layout: OissRecord<StoreLayoutData>): OissRecord<StoreLayoutData> {
  const d = layout.data as Partial<StoreLayoutData> & { store: StoreLayoutData["store"] };
  return { ...layout, data: { ...d, zones: d.zones ?? [], fixtures: d.fixtures ?? [], shelves: d.shelves ?? [], facings: d.facings ?? [], cameras: d.cameras ?? [] } as StoreLayoutData };
}

/** Reads loaded texts into records, says what wasn't read and why, and makes the chosen day the agents can read. */
export async function readTexts(texts: LoadedText[], options: ReadOptions = {}): Promise<ExplorerData> {
  const problems: string[] = [];
  const notes: string[] = [];
  const unread: Unread[] = [];
  const sources: ExplorerData["sources"] = [];
  const byId = new Map<string, AnyRecord>();
  const fileRecords = new Map<string, { count: number; text: string }>();
  const notJson: string[] = [];
  const repeated: string[] = [];
  let manifest: Manifest | undefined;
  let itemMaster: ItemMaster | undefined;

  for (const { name, text } of texts) {
    const { values, problems: bad, badLines } = parseValues(name, text);
    problems.push(...bad.slice(0, 5));
    if (bad.length > 5) problems.push(`${name}: ${bad.length - 5} more lines aren't JSON.`);
    if (badLines.length) notJson.push(`${name}, line${badLines.length > 1 ? "s" : ""} ${badLines.slice(0, 8).join(", ")}${badLines.length > 8 ? "…" : ""}`);
    let count = 0;
    const others: string[] = [];
    for (const v of values) {
      if (isRecord(v)) {
        count++;
        if (byId.has(v.id)) repeated.push(v.id);
        else byId.set(v.id, v);
      } else if (isManifest(v)) manifest = v;
      else if (isItemMaster(v)) itemMaster = v;
      else if (isDayIndex(v)) notes.push(`${name} lists the days in a folder of days; the days themselves come from their own folders.`);
      else others.push(JSON.stringify(v).slice(0, 120));
    }
    if (others.length)
      unread.push({
        reason: "not-a-record",
        message: `${name}: ${others.length === values.length ? "isn't OISS records" : `${others.length} of its ${values.length} values aren't OISS records`} (a record has an id, type, time, specversion and data), so ${others.length === 1 ? "it was" : "they were"} skipped.`,
        count: others.length,
        samples: others.slice(0, 2),
      });
    if (count) sources.push({ name, records: count });
    fileRecords.set(baseName(name), { count, text });
  }
  if (notJson.length) unread.unshift({ reason: "not-json", message: "Lines that aren't JSON were skipped.", count: notJson.length, samples: notJson });
  if (repeated.length) unread.push({ reason: "repeated-id", message: `${plural(repeated.length, "record")} repeated an id already loaded; the first copy of each is kept.`, count: repeated.length, ids: [...new Set(repeated)] });

  // A day folder's manifest says how many records each file holds and its SHA-256: check what was read against it.
  if (manifest) {
    for (const [file, want] of Object.entries(manifest.files)) {
      const got = fileRecords.get(file);
      if (!got) {
        if (want.records) problems.push(`manifest.json lists ${file} with ${want.records} records, but it wasn't loaded.`);
        continue;
      }
      if (want.records !== undefined && want.records !== got.count) problems.push(`${file} holds ${got.count} records; manifest.json says ${want.records}.`);
      if (want.sha256 && (await sha256(got.text)) !== want.sha256) problems.push(`${file} doesn't match the SHA-256 in manifest.json, so it changed after the manifest was written.`);
    }
  }

  // Store days: every record that isn't a StoreLayout belongs to its store's local date.
  const all = [...byId.values()].sort(byTime);
  const dayCount = new Map<string, number>();
  for (const r of all) if (r.type !== LAYOUT) dayCount.set(`${r.oissstore}|${dateOf(r)}`, (dayCount.get(`${r.oissstore}|${dateOf(r)}`) ?? 0) + 1);
  const days: LoadedDay[] = [...dayCount].map(([key, n]) => ({ key, store: key.split("|")[0]!, date: key.split("|")[1]!, records: n })).sort((a, b) => b.records - a.records || a.key.localeCompare(b.key));
  const chosen = days.find((d) => d.key === options.day) ?? days[0];
  if (days.length > 1) notes.push(`${days.length} store days were loaded; this shows ${chosen!.store} on ${chosen!.date}. Pick another day to see its records.`);

  // The chosen day's StoreLayout: the latest of its store at or before the day's end, else its store's latest.
  const layouts = all.filter((r): r is OissRecord<StoreLayoutData> => r.type === LAYOUT && (!chosen || r.oissstore === chosen.store));
  const dayEnd = chosen ? `${chosen.date}T23:59:59` : "￿";
  const layoutRecord = [...layouts].reverse().find((l) => l.time.slice(0, 19) <= dayEnd) ?? layouts.at(-1);
  if (layouts.length > 1) notes.push(`${layouts.length} StoreLayout records were loaded for ${layoutRecord!.oissstore}; ${layoutRecord!.id} describes the store on this day.`);
  const records = all.filter((r) => (r.type === LAYOUT ? r === layoutRecord || (!chosen && !layoutRecord) : !!chosen && r.oissstore === chosen.store && dateOf(r) === chosen.date));

  // StoreLayouts of other stores are left for those stores' days; when only one day was loaded, say whose they are.
  const otherStores = all.filter((r) => r.type === LAYOUT && layoutRecord && r.oissstore !== layoutRecord.oissstore);
  if (otherStores.length && days.length <= 1) unread.push({ reason: "other-store", message: `${otherStores.length === 1 ? "A StoreLayout is" : `${otherStores.length} StoreLayouts are`} of another store than the records, so the agents don't use ${otherStores.length === 1 ? "it" : "them"}.`, count: otherStores.length, ids: otherStores.map((r) => r.id) });

  // Records the agents can't read: a type the spec doesn't define (listed only), or a version they don't know.
  const other = records.filter((r) => r.type !== LAYOUT && !TYPE_LIST[r.type]);
  if (other.length) unread.push({ reason: "unknown-type", message: `${plural(other.length, "record")} ${other.length === 1 ? "is" : "are"} of a type OISS doesn't define (${[...new Set(other.map((r) => r.type))].join(", ")}): listed, but the agents don't read ${other.length === 1 ? "it" : "them"}.`, count: other.length, ids: other.map((r) => r.id) });
  const unknownVersion = records.filter((r) => (TYPE_LIST[r.type] || r.type === LAYOUT) && !canRead(r));
  if (unknownVersion.length) unread.push({ reason: "unknown-version", message: `${plural(unknownVersion.length, "record")} ${unknownVersion.length === 1 ? "names" : "name"} an OISS version the agents can't read (${[...new Set(unknownVersion.map((r) => r.oissversion))].join(", ")}): listed, but the agents leave ${unknownVersion.length === 1 ? "it" : "them"} out.`, count: unknownVersion.length, ids: unknownVersion.map((r) => r.id) });

  const issues = new Map<string, Problem[]>();
  if (options.check)
    for (const r of records) {
      const p = options.check(r);
      if (p.length) issues.set(r.id, p);
    }

  const base: ExplorerData = { records, other, sources, problems, unread, issues, notes, days, day: chosen?.key };
  if (!layoutRecord) {
    if (records.length) notes.push("There is no StoreLayout record for this store, so the records can be listed and inspected, but the agents can't place them in a store. Load the folder's store-layout.json too to ask the store.");
    return base;
  }
  if (!canRead(layoutRecord)) {
    notes.push(`The StoreLayout names OISS ${layoutRecord.oissversion}, which the agents can't read, so they can't place the records in a store.`);
    return base;
  }
  const layout = readableLayout(layoutRecord);
  const leftOut = new Set<AnyRecord>([...other, ...unknownVersion]);
  const day: DayRecords = { storeLayout: layout, shelfObservations: [], zoneMetrics: [], shopperPaths: [], evidence: [], incidents: [], tasks: [] };
  for (const r of records) {
    const list = TYPE_LIST[r.type];
    if (list && !leftOut.has(r)) ((day[list] ??= []) as AnyRecord[]).push(r);
  }
  const date = chosen?.date ?? manifest?.date ?? layout.time.slice(0, 10);
  // OISS 0.3 Item and Price records say what each product is and costs, so they stand in for an item master.
  if (!itemMaster && day.itemRecords?.length) {
    itemMaster = itemMasterFrom(layout.oissstore, date, day.itemRecords, day.prices ?? []);
    notes.push(`Item names, departments and prices come from the ${plural(day.itemRecords.length, "Item record")}${day.prices?.length ? ` and ${plural(day.prices.length, "Price record")}` : ""}.`);
  }
  if (!itemMaster) notes.push("There is no item master (item-master.json) and no Item records, so items are known by their GTIN.");
  const files: DayFiles = { store: layout.oissstore, date, seed: 0, origin: "imported", records: day, itemMaster: itemMaster ?? { store: layout.oissstore, note: "No item master was loaded.", items: [] } };
  return { ...base, files };
}

/**
 * An item master built from OISS Item and Price records: each item's latest Item record, its regular price in
 * effect on the day (or its latest), and whether a promotion price is in effect on the day.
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
    note: "Built from the loaded Item and Price records.",
    items: [...latest.values()].map(({ data: d }) => {
      const ps = byItem.get(d.gtin) ?? [];
      const regular = ps.filter((p) => p.data.priceType === "regular");
      const price = (regular.filter(onDay).at(-1) ?? regular.at(-1) ?? ps.at(-1))?.data.amount ?? { amount: 0, currency: "USD" };
      return { gtin: d.gtin, name: d.name, department: d.department ?? "", category: d.category ?? d.department ?? "", price, casePack: d.casePack ?? 1, shrinkRisk: "", promo: ps.some((p) => p.data.priceType === "promotion" && onDay(p)) };
    }),
  };
}

/** The Explorer's view of a day the site already has, such as the golden day. */
export function fromDayFiles(files: DayFiles, check?: (record: unknown) => Problem[]): ExplorerData {
  const r = files.records;
  const records = allRecords(r).sort(byTime);
  const issues = new Map<string, Problem[]>();
  if (check)
    for (const x of records) {
      const p = check(x);
      if (p.length) issues.set(x.id, p);
    }
  const key = `${files.store}|${files.date}`;
  return { files, records, other: [], sources: [{ name: `${files.store} ${files.date}`, records: records.length }], problems: [], unread: [], issues, notes: [], days: [{ key, store: files.store, date: files.date, records: records.length - 1 }], day: key };
}
