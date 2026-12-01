import type { DayFiles } from "./load.ts";
import type { AnyRecord, DayRecords, ItemMaster, OissRecord, StoreLayoutData } from "./oiss.ts";

/**
 * Reading OISS records for the Explorer: a day folder the way oiss-metropolis-lab and the store simulator write it
 * (store-layout.json, one .jsonl file per record type, manifest.json and, from the simulator, item-master.json), or
 * records pasted or dropped on their own. Nothing leaves the browser. Records are sorted by their own `type`, not
 * by the file they came in, so any mix of files works, and a reader's rules apply: optional lists a StoreLayout
 * leaves out are read as empty, and a record type the Explorer doesn't index is still listed.
 */

/** One file or one paste, by name: a path such as "lab-example/2026-11-17/zone-metrics.jsonl", or "pasted". */
export interface LoadedText {
  name: string;
  text: string;
}

export interface ExplorerData {
  /** What the agents and the record inspector read: there whenever the records include a StoreLayout. */
  files?: DayFiles;
  /** Every OISS record read, the StoreLayout included, oldest first. */
  records: AnyRecord[];
  /** Records of types the Explorer doesn't index, such as a vendor's own record type. They are listed only. */
  other: AnyRecord[];
  /** Each file read and how many records it held. */
  sources: { name: string; records: number }[];
  /** Things wrong with what was read: lines that aren't JSON, files that don't match their manifest. */
  problems: string[];
  /** Things worth knowing that aren't wrong, such as a day without an item master. */
  notes: string[];
}

/** Where each OISS record type goes in a day. */
const TYPE_LIST: Record<string, Exclude<keyof DayRecords, "storeLayout">> = {
  "oiss.ShelfObservation": "shelfObservations",
  "oiss.ZoneMetric": "zoneMetrics",
  "oiss.ShopperPath": "shopperPaths",
  "oiss.Evidence": "evidence",
  "oiss.Incident": "incidents",
  "oiss.Task": "tasks",
};
const LAYOUT = "oiss.StoreLayout";

const baseName = (name: string) => name.split(/[\\/]/).pop() ?? name;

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
export function parseValues(name: string, text: string): { values: unknown[]; problems: string[] } {
  const body = text.replace(/^﻿/, "").trim();
  if (!body) return { values: [], problems: [] };
  try {
    const whole = JSON.parse(body) as unknown;
    return { values: Array.isArray(whole) ? whole : [whole], problems: [] };
  } catch {
    // Not one JSON value: read it as JSON Lines.
  }
  const values: unknown[] = [];
  const problems: string[] = [];
  body.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    try {
      values.push(JSON.parse(line));
    } catch (err) {
      problems.push(`${name}, line ${i + 1}: not JSON (${err instanceof Error ? err.message.replace(/ in JSON at position.*$/, "") : String(err)}).`);
    }
  });
  return { values, problems };
}

async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The calendar date most of the records fall on, in their own offsets: "2026-11-17". */
function mostCommonDate(records: AnyRecord[]): string | undefined {
  const counts = new Map<string, number>();
  for (const r of records) {
    const d = /^\d{4}-\d{2}-\d{2}/.exec(r.time)?.[0];
    if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** A StoreLayout with the optional lists it left out read as empty, as a lenient reader takes them. */
export function readableLayout(layout: OissRecord<StoreLayoutData>): OissRecord<StoreLayoutData> {
  const d = layout.data as Partial<StoreLayoutData> & { store: StoreLayoutData["store"] };
  return { ...layout, data: { ...d, zones: d.zones ?? [], fixtures: d.fixtures ?? [], shelves: d.shelves ?? [], facings: d.facings ?? [], cameras: d.cameras ?? [] } as StoreLayoutData };
}

/** Reads loaded texts into records, and a day the agents can read when there is a StoreLayout. */
export async function readTexts(texts: LoadedText[]): Promise<ExplorerData> {
  const problems: string[] = [];
  const notes: string[] = [];
  const sources: ExplorerData["sources"] = [];
  const byId = new Map<string, AnyRecord>();
  const fileRecords = new Map<string, { count: number; text: string }>();
  let manifest: Manifest | undefined;
  let itemMaster: ItemMaster | undefined;

  for (const { name, text } of texts) {
    const { values, problems: bad } = parseValues(name, text);
    problems.push(...bad);
    let count = 0;
    let notRecords = 0;
    let repeated = 0;
    for (const v of values) {
      if (isRecord(v)) {
        count++;
        if (byId.has(v.id)) repeated++;
        else byId.set(v.id, v);
      } else if (isManifest(v)) manifest = v;
      else if (isItemMaster(v)) itemMaster = v;
      else if (isDayIndex(v)) notes.push(`${name} lists the days in a folder of days. Open one day's folder, such as the folder with store-layout.json in it.`);
      else notRecords++;
    }
    // One line per file, so a vendor's raw export dropped in with a day folder doesn't bury everything else.
    if (notRecords) notes.push(`${name}: ${notRecords === values.length ? "isn't OISS records" : `${notRecords} of its ${values.length} values aren't OISS records`} (an OISS record has an id, type, time, specversion and data), so ${notRecords === values.length ? "it was" : "they were"} skipped.`);
    if (repeated) problems.push(`${name}: ${repeated} record${repeated === 1 ? " was" : "s were"} already loaded with the same id; the first copy is kept.`);
    if (count) sources.push({ name, records: count });
    fileRecords.set(baseName(name), { count, text });
  }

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

  const records = [...byId.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id));
  const layouts = records.filter((r) => r.type === LAYOUT) as OissRecord<StoreLayoutData>[];
  const other = records.filter((r) => r.type !== LAYOUT && !TYPE_LIST[r.type]);
  if (other.length) notes.push(`${other.length} record${other.length === 1 ? " is" : "s are"} of a type the Explorer lists but doesn't index (${[...new Set(other.map((r) => r.type))].join(", ")}).`);

  if (!layouts.length) {
    if (records.length) notes.push("There is no StoreLayout record, so the records can be listed and inspected, but the agents can't place them in a store. Load the folder's store-layout.json too to ask the store.");
    return { records, other, sources, problems, notes };
  }
  const layout = readableLayout(layouts.at(-1)!);
  if (layouts.length > 1) notes.push(`${layouts.length} StoreLayout records were loaded; the latest, ${layout.id}, describes the store.`);
  const store = layout.oissstore;
  const foreign = records.filter((r) => r.oissstore !== store);
  if (foreign.length) problems.push(`${foreign.length} record${foreign.length === 1 ? " is" : "s are"} from another store than ${store} (the StoreLayout's store).`);

  const day: DayRecords = { storeLayout: layout, shelfObservations: [], zoneMetrics: [], shopperPaths: [], evidence: [], incidents: [], tasks: [] };
  for (const r of records) {
    const list = TYPE_LIST[r.type];
    if (list) (day[list] as AnyRecord[]).push(r);
  }
  const content = records.filter((r) => r.type !== LAYOUT);
  const date = manifest?.date ?? mostCommonDate(content) ?? layout.time.slice(0, 10);
  const otherDays = content.filter((r) => !r.time.startsWith(date)).length;
  if (otherDays) notes.push(`${otherDays} record${otherDays === 1 ? " falls" : "s fall"} on another day than ${date}; the agents read the store's day as ${date}.`);
  if (!itemMaster) notes.push("There is no item master (item-master.json), so items are named by their GTIN.");

  const files: DayFiles = { store, date, seed: 0, origin: "imported", records: day, itemMaster: itemMaster ?? { store, note: "No item master was loaded.", items: [] } };
  return { files, records, other, sources, problems, notes };
}

/** The Explorer's view of a day the site already has, such as the golden day. */
export function fromDayFiles(files: DayFiles): ExplorerData {
  const r = files.records;
  const records = [r.storeLayout, ...r.shelfObservations, ...r.zoneMetrics, ...r.shopperPaths, ...(r.evidence ?? []), ...(r.incidents ?? []), ...(r.tasks ?? [])].sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id)) as AnyRecord[];
  return { files, records, other: [], sources: [{ name: `${files.store} ${files.date}`, records: records.length }], problems: [], notes: [] };
}
