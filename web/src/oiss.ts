// The parts of OISS records that the demo reads, in the current version's shape (see versions.ts). The app works only from OISS records
// (plus the retailer's item master), the same way any other consumer would.

export interface Point {
  x: number;
  y: number;
}
export interface Money {
  amount: number;
  currency: string;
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
export interface Window {
  start: string;
  end: string;
}

export interface OissRecord<D> {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  time: string;
  subject: string;
  oissversion: string;
  oissstore: string;
  oissprivacy: string;
  dataschema?: string;
  datacontenttype?: string;
  data: D;
}

export interface Zone {
  id: string;
  name: string;
  kind: string;
  polygon: Point[];
}
export interface Fixture {
  id: string;
  zone: string;
  kind: string;
  footprint: Point[];
}
export interface Shelf {
  id: string;
  fixture: string;
  level: number;
  height: number;
}
export interface Facing {
  id: string;
  shelf: string;
  sequence: number;
  width: number;
  gtin: string;
  facings: number;
  capacity: number;
  shelfPrice?: Money;
}
export interface Camera {
  id: string;
  position: Point & { z: number };
  /** Degrees, 0 along +x, increasing toward +y. */
  yaw?: number;
  pitch?: number;
  hfov?: number;
  vfov?: number;
  range?: number;
  covers?: string[];
}
export interface StoreLayoutData {
  provenance: Provenance;
  store: { id: string; storeNumber: string; banner: string; name: string; timezone: string; floor: { width: number; depth: number; units: string } };
  planogramVersion: string;
  zones: Zone[];
  fixtures: Fixture[];
  shelves: Shelf[];
  facings: Facing[];
  cameras: Camera[];
}

export type ShelfStatus = "in_stock" | "low_stock" | "out_of_stock" | "unknown";
export interface ShelfObservationData {
  provenance: Provenance;
  window: Window;
  location: { zone: string; fixture: string; shelf: string; facing: string; camera?: string };
  /** Missing on a price check from a source that can't see the shelf, such as a shelf label system. */
  status?: ShelfStatus;
  observedGtin?: string;
  planogramGtin?: string;
  fillLevel?: number;
  tagPrice?: Money;
  systemPrice?: Money;
  flags?: string[];
  confidence: number;
  evidence?: string[];
  extensions?: Record<string, { schema?: string; data: unknown }>;
}

export interface ZoneMetricData {
  provenance: Provenance;
  window: Window;
  location: { zone: string };
  metrics: {
    traffic?: number;
    avgOccupancy?: number;
    peakOccupancy?: number;
    avgDwellSeconds?: number;
    queueLength?: number;
    avgWaitSeconds?: number;
    openLanes?: number;
  };
  confidence: number;
}

export interface ShopperPathData {
  provenance: Provenance;
  window: Window;
  objectClass: string;
  idValidUntil: string;
  points: { t: string; x: number; y: number }[];
  confidence?: number;
}

export interface EvidenceData {
  provenance: Provenance;
  window: Window;
  location: { zone?: string; fixture?: string; shelf?: string; facing?: string; camera?: string };
  mediaType: string;
  uri: string;
  sha256?: string;
  redaction: string;
  retainUntil: string;
  accessRoles: string[];
}

export interface IncidentData {
  provenance: Provenance;
  window: Window;
  location: { zone?: string; fixture?: string; camera?: string };
  incidentType: string;
  severity?: "low" | "medium" | "high";
  status: "open" | "under_review" | "confirmed" | "dismissed";
  gtins?: string[];
  paths?: string[];
  summary?: string;
  confidence: number;
  evidence?: string[];
}

export type TaskKind = "replenish" | "recover" | "fix_shelf_tag" | "go_back" | "open_lane" | "review_exception" | "cleanup" | "other";
export type TaskState = "open" | "assigned" | "in_progress" | "done" | "verified" | "cancelled";
export interface TaskData {
  provenance: Provenance;
  kind: TaskKind;
  state: TaskState;
  title: string;
  createdBy: string;
  assignedTo?: string;
  due?: string;
  location: { zone?: string; fixture?: string; shelf?: string; facing?: string };
  basedOn?: string[];
  /** Who approved it before it was raised, and when (OISS 0.3). */
  approval?: { approvedBy: string; approvedAt: string };
  verification?: { required: boolean; verifiedBy?: string };
  /** How the task ended: why it was cancelled, or what a review found. */
  resolution?: { outcome: TaskOutcome; note?: string; resolvedBy?: string; resolvedAt?: string };
}

/** A comment on records that already exist (OISS 0.3). It never changes the state of what they describe. */
export interface AnnotationData {
  provenance: Provenance;
  /** The records it comments on; the first is its subject. */
  about: string[];
  kind: "second_look" | "review" | "note";
  /** What the annotator found, in the vocabulary of the records it comments on. */
  finding?: { status?: ShelfStatus };
  agrees?: boolean;
  note?: string;
  confidence?: number;
  evidence?: string[];
  window?: Window;
  location?: { zone?: string; fixture?: string; shelf?: string; facing?: string; camera?: string };
  extensions?: Record<string, { schema?: string; data: unknown }>;
}

/** What a product is (OISS 0.3). subject is its GTIN. */
export interface ItemData {
  provenance: Provenance;
  gtin: string;
  name: string;
  brand?: string;
  size?: { value: number; unit: string };
  department?: string;
  category?: string;
  gpcBrick?: string;
  casePack?: number;
  active: boolean;
}

/** A price in effect for one item over window (OISS 0.3). subject is the price's own id. */
export interface PriceData {
  provenance: Provenance;
  window: Window;
  gtin: string;
  priceType: "regular" | "promotion" | "clearance" | "member";
  amount: Money;
  unitPrice?: { amount: Money; per: string };
  promotion?: { id: string; name?: string };
}

/** How the store runs (OISS 0.3). subject is the store id. */
export interface StoreProfileData {
  provenance: Provenance;
  hours: { day: string; open: string; close: string }[];
  exceptions?: { date: string; closed?: boolean; open?: string; close?: string; note?: string }[];
  teams?: { id: string; name: string; departments?: string[]; zones?: string[]; taskKinds?: TaskKind[] }[];
  checkout?: { staffedLanes?: number; selfCheckoutStations?: number };
  rules?: { id: string; description: string; metric: string; comparator: ">=" | ">" | "<=" | "<" | "="; threshold: number; unit?: string }[];
}

/** What one feed covered over window (OISS 0.3). subject is the feed's id. */
export interface FeedStatusData {
  provenance: Provenance;
  window: Window;
  state: "ok" | "partial" | "down";
  recordTypes?: string[];
  coverage?: { zones?: string[]; fixtures?: string[]; completeness?: number };
  outages?: { start: string; end: string; reason?: string }[];
}

/** Units and sales for one item over window, aggregate only (OISS 0.3). subject is the GTIN. */
export interface SalesSummaryData {
  provenance: Provenance;
  window: Window;
  gtin: string;
  units: number;
  sales: Money;
}

/** Units on hand and on order for one item (OISS 0.3). subject is the GTIN. */
export interface InventoryData {
  provenance: Provenance;
  gtin: string;
  onHand: { salesFloor?: number; backroom: number };
  onOrder?: { units: number; due?: string }[];
}

export type TaskOutcome = "duplicate" | "resolved_elsewhere" | "no_backroom_stock" | "no_longer_needed" | "confirmed_loss" | "customer_paid" | "false_alarm" | "other";

/** The retailer's item master. Not an OISS record: OISS refers to items by GTIN. */
export interface ItemMaster {
  store: string;
  note: string;
  items: { gtin: string; name: string; department: string; category: string; price: Money; casePack: number; shrinkRisk: string; promo: boolean }[];
}

export interface DayRecords {
  storeLayout: OissRecord<StoreLayoutData>;
  shelfObservations: OissRecord<ShelfObservationData>[];
  zoneMetrics: OissRecord<ZoneMetricData>[];
  shopperPaths: OissRecord<ShopperPathData>[];
  /** Shelf images behind low-stock and out-of-stock reads. Days written before M2 have none. */
  evidence?: OissRecord<EvidenceData>[];
  /** Loss prevention incidents for review. Days written before M3 have none. */
  incidents?: OissRecord<IncidentData>[];
  /** Store tasks and every status change to them. Days written before M4 have none. */
  tasks?: OissRecord<TaskData>[];
  /** Comments on other records, such as second looks at a shelf read. Only OISS 0.3 and later has them. */
  annotations?: OissRecord<AnnotationData>[];
  /** Reference records, new in OISS 0.3: what the store is and how it runs. */
  itemRecords?: OissRecord<ItemData>[];
  prices?: OissRecord<PriceData>[];
  storeProfiles?: OissRecord<StoreProfileData>[];
  feedStatuses?: OissRecord<FeedStatusData>[];
  salesSummaries?: OissRecord<SalesSummaryData>[];
  inventory?: OissRecord<InventoryData>[];
}

/** Where each OISS record type other than StoreLayout goes in a day's records, in the spec's order. */
export const RECORD_LISTS = {
  "oiss.ShelfObservation": "shelfObservations",
  "oiss.ZoneMetric": "zoneMetrics",
  "oiss.ShopperPath": "shopperPaths",
  "oiss.Incident": "incidents",
  "oiss.Evidence": "evidence",
  "oiss.Task": "tasks",
  "oiss.Annotation": "annotations",
  "oiss.Item": "itemRecords",
  "oiss.Price": "prices",
  "oiss.StoreProfile": "storeProfiles",
  "oiss.FeedStatus": "feedStatuses",
  "oiss.SalesSummary": "salesSummaries",
  "oiss.Inventory": "inventory",
} as const satisfies Record<string, Exclude<keyof DayRecords, "storeLayout">>;

/** Every record of a day, the StoreLayout first, then each list in the spec's order. */
export function allRecords(r: DayRecords): AnyRecord[] {
  return [r.storeLayout, ...Object.values(RECORD_LISTS).flatMap((k) => (r[k] ?? []) as AnyRecord[])];
}

export type AnyRecord =
  | OissRecord<StoreLayoutData>
  | OissRecord<ShelfObservationData>
  | OissRecord<ZoneMetricData>
  | OissRecord<ShopperPathData>
  | OissRecord<EvidenceData>
  | OissRecord<IncidentData>
  | OissRecord<TaskData>
  | OissRecord<AnnotationData>
  | OissRecord<ItemData>
  | OissRecord<PriceData>
  | OissRecord<StoreProfileData>
  | OissRecord<FeedStatusData>
  | OissRecord<SalesSummaryData>
  | OissRecord<InventoryData>;
