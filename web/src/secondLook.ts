import type { SecondLookReply } from "./assistant/secondLookShared.ts";
import { SECOND_LOOK_SOURCE_SUFFIX, type Disagreement, type IndexedDay } from "./day.ts";
import type { DayFiles } from "./load.ts";
import type { EvidenceData, OissRecord, ShelfObservationData } from "./oiss.ts";
import { shelfPicture } from "./shelfPicture.ts";

/**
 * The second look at a vendor disagreement. When the shelf-scanning robot and a shelf camera disagree about
 * whether a facing has stock, the store takes a fresh frame from that shelf camera and asks NVIDIA Cosmos
 * Reason what it shows. The answer goes back into the day as two ordinary OISS records from a third
 * source: an Evidence record for the frame and a ShelfObservation with the verdict, which cites it. Any
 * OISS consumer, the store insights agent included, reads them like any other source.
 */

/** The retailer's own namespace, for what OISS doesn't define: why the model said what it said. */
export const SECOND_LOOK_EXTENSION = "com.example.demogrocery";

export interface SecondLook {
  /** The day the records belong to: its store, date and seed. */
  day: string;
  evidence: OissRecord<EvidenceData>;
  observation: OissRecord<ShelfObservationData>;
}

export const dayKey = (f: DayFiles) => `${f.store}|${f.date}|${f.seed}`;

/** The records of every second look taken on this day, added to the day's own. */
export function withSecondLooks(files: DayFiles, looks: SecondLook[]): DayFiles {
  const here = looks.filter((l) => l.day === dayKey(files));
  if (!here.length) return files;
  const r = files.records;
  return { ...files, records: { ...r, shelfObservations: [...r.shelfObservations, ...here.map((l) => l.observation)], evidence: [...(r.evidence ?? []), ...here.map((l) => l.evidence)] } };
}

/** Store time t, in seconds since midnight, as an ISO timestamp with the store's offset. */
function isoAt(day: IndexedDay, t: number): string {
  const offset = day.files.records.storeLayout.time.slice(19) || "Z";
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  const minutes = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return `${new Date(day.midnightMs + Math.round(t) * 1000 + minutes * 60_000).toISOString().slice(0, 19)}${offset}`;
}

/** Asks the site's second look function about a frame. */
export async function askSecondLook(image: string, item: string, category: string, url = "/api/second-look"): Promise<SecondLookReply> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ image, item, category }) });
  } catch {
    throw new Error("Couldn't reach the second look.");
  }
  const body = (await res.json().catch(() => null)) as (SecondLookReply & { error?: string }) | null;
  if (res.status === 404) throw new Error("The second look runs on the deployed site, not on the local dev server.");
  if (!res.ok || !body || typeof body.status !== "string") throw new Error(body?.error ?? `The second look answered ${res.status}.`);
  return body;
}

/** The second look's two records: the frame, and what the model saw in it. */
export function secondLookRecords(day: IndexedDay, d: Disagreement, t: number, reply: SecondLookReply, seq: number): SecondLook {
  const v = day.facings[d.facing]!;
  const files = day.files;
  const store = files.store;
  const date = files.date.replace(/-/g, "");
  const n = String(seq).padStart(3, "0");
  const at = Math.floor(t);
  const time = isoAt(day, at);
  const window = { start: isoAt(day, at - 10), end: time };
  const camera = d.other.data.location.camera;
  const location = { zone: v.zone, fixture: v.fixture.id, shelf: d.robot.data.location.shelf, facing: v.facing.id };
  const provenance = { system: "Second look (in-house)", model: { name: reply.model }, synthetic: true };
  const schemaOf = (type: string, file: string) => (day.stream.find((r) => r.type === type)?.dataschema ?? `https://raw.githubusercontent.com/bcyong/oiss/v0.2/schemas/v0.2/${file}`);
  const source = `urn:oiss:${store}:second-look`;
  const retain = new Date(Date.parse(`${files.date}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
  const envelope = { specversion: "1.0" as const, source, time, datacontenttype: "application/json", oissversion: "0.2", oissstore: store };
  const evidenceId = `ev-${date}-look-${n}`;
  const evidence: OissRecord<EvidenceData> = {
    ...envelope,
    id: evidenceId,
    type: "oiss.Evidence",
    subject: evidenceId,
    dataschema: schemaOf("oiss.Evidence", "evidence.schema.json"),
    oissprivacy: "restricted",
    data: { provenance, window, location: { ...location, ...(camera ? { camera } : {}) }, mediaType: "image/jpeg", uri: `evidence/${files.date}/${evidenceId}.jpg`, redaction: "cropped_to_shelf", retainUntil: `${retain}T00:00:00${time.slice(19)}`, accessRoles: ["store_manager", "department_manager"] },
  };
  const observation: OissRecord<ShelfObservationData> = {
    ...envelope,
    id: `so-${date}-look-${n}`,
    type: "oiss.ShelfObservation",
    subject: v.facing.id,
    dataschema: schemaOf("oiss.ShelfObservation", "shelf-observation.schema.json"),
    oissprivacy: "operational",
    data: {
      provenance,
      window,
      location,
      status: reply.status,
      planogramGtin: v.facing.gtin,
      confidence: reply.confidence,
      evidence: [evidenceId],
      extensions: { [SECOND_LOOK_EXTENSION]: { data: { reason: reply.reason, lookedAgainAt: [d.robot.id, d.other.id] } } },
    },
  };
  return { day: dayKey(files), evidence, observation };
}

/** Draws the frame, asks the model about it, and returns the second look's records. */
export async function takeSecondLook(day: IndexedDay, d: Disagreement, t: number, seq: number, ask = askSecondLook): Promise<SecondLook> {
  const v = day.facings[d.facing]!;
  const picture = await shelfPicture(day.files, v.facing.id, t);
  if (!picture) throw new Error("Couldn't draw a frame of that facing.");
  const item = day.items.get(v.facing.gtin);
  const reply = await ask(picture.url, item?.name ?? v.facing.gtin, item?.category ?? "Grocery");
  return secondLookRecords(day, d, t, reply, seq);
}

/** What a second look's model said, from its record. */
export function secondLookReason(r: OissRecord<ShelfObservationData>): string | undefined {
  const data = r.data.extensions?.[SECOND_LOOK_EXTENSION]?.data as { reason?: unknown } | undefined;
  return typeof data?.reason === "string" ? data.reason : undefined;
}

export const isSecondLook = (r: { source: string }) => r.source.endsWith(SECOND_LOOK_SOURCE_SUFFIX);
