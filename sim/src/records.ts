/** OISS record envelopes (CloudEvents 1.0, structured JSON): v0.2, and v0.3 for the reference records new in it. See spec/envelope.md. */

import { OISS_VERSION, type OissVersion, schemaBase } from "../../adapters/src/common.ts";

export { OISS_VERSION };
export const SCHEMA_BASE = schemaBase(OISS_VERSION);
export const SIM_VERSION = "0.1.0";

export type RecordType = "StoreLayout" | "ShelfObservation" | "ZoneMetric" | "ShopperPath" | "Incident" | "Evidence" | "Task" | "Item" | "Price" | "StoreProfile" | "FeedStatus" | "SalesSummary" | "Inventory";
export type PrivacyClass = "operational" | "aggregate" | "anonymous_path" | "restricted";

const SCHEMA_FILE: Record<RecordType, string> = {
  StoreLayout: "store-layout.schema.json",
  ShelfObservation: "shelf-observation.schema.json",
  ZoneMetric: "zone-metric.schema.json",
  ShopperPath: "shopper-path.schema.json",
  Incident: "incident.schema.json",
  Evidence: "evidence.schema.json",
  Task: "task.schema.json",
  Item: "item.schema.json",
  Price: "price.schema.json",
  StoreProfile: "store-profile.schema.json",
  FeedStatus: "feed-status.schema.json",
  SalesSummary: "sales-summary.schema.json",
  Inventory: "inventory.schema.json",
};

/** The record types new in OISS 0.3, which the simulator writes as 0.3 records. */
const SINCE_0_3 = new Set<RecordType>(["Item", "Price", "StoreProfile", "FeedStatus", "SalesSummary", "Inventory"]);

export interface OissRecord<D = Record<string, unknown>> {
  specversion: "1.0";
  id: string;
  source: string;
  type: `oiss.${RecordType}`;
  time: string;
  subject: string;
  dataschema: string;
  datacontenttype: "application/json";
  /** The simulator writes OISS_VERSION; records adapted from a vendor may carry an older one. */
  oissversion: OissVersion;
  oissstore: string;
  oissprivacy: PrivacyClass;
  data: D;
}

export interface Provenance {
  system: string;
  vendor?: string;
  model?: { name: string; version?: string };
  adapter?: { name: string; version: string };
  /** What kind of source it is (OISS 0.3), such as shelf_robot or shelf_camera. */
  sourceKind?: string;
  synthetic?: boolean;
}

export function record<D>(type: RecordType, fields: { id: string; source: string; time: string; subject: string; store: string; privacy: PrivacyClass; data: D }): OissRecord<D> {
  const version: OissVersion = SINCE_0_3.has(type) ? "0.3" : OISS_VERSION;
  return {
    specversion: "1.0",
    id: fields.id,
    source: fields.source,
    type: `oiss.${type}`,
    time: fields.time,
    subject: fields.subject,
    dataschema: schemaBase(version) + SCHEMA_FILE[type],
    datacontenttype: "application/json",
    oissversion: version,
    oissstore: fields.store,
    oissprivacy: fields.privacy,
    data: fields.data,
  };
}

/** Record ids unique per source and day: prefix-YYYYMMDD-000001. */
export function idMaker(prefix: string, date: string): () => string {
  let n = 0;
  const day = date.replaceAll("-", "");
  return () => `${prefix}-${day}-${String(++n).padStart(6, "0")}`;
}

export const byTime = (a: OissRecord, b: OissRecord): number => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
