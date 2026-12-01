import type { SecondLookInput, SecondLookReply } from "./assistant/secondLookShared.ts";
import { crossCheckFacing } from "./crossCheck.ts";
import { isCamera, SECOND_LOOK_EXTENSION, secondsOf, type Disagreement, type IndexedDay } from "./day.ts";
import type { LookOutcome, LookTarget } from "./assistant/look.ts";
import type { DayFiles } from "./load.ts";
import type { AnnotationData, EvidenceData, OissRecord, ShelfObservationData } from "./oiss.ts";
import { shelfPicture } from "./shelfPicture.ts";

/**
 * The second look at a vendor disagreement. When the shelf-scanning robot and a shelf camera disagree about
 * whether a facing has stock, the store takes a fresh frame from that shelf camera and asks an NVIDIA vision
 * model what it shows: Nemotron 3 Nano Omni, or whichever model the site names. The answer goes back into the day as two OISS
 * records from a third source: an Evidence record for the frame, and an Annotation on the two reads that disagree,
 * with what the model saw. An Annotation comments on records and never changes a facing's status, so the reads
 * stand as their sources sent them and the look shows beside them. The answer is also cross-checked against the
 * facing's other records, none of them images (see crossCheck.ts).
 */

export interface SecondLook {
  /** The day the records belong to: its store, date and seed. */
  day: string;
  /** The fresh frame; a look at evidence already in the records has none. */
  evidence?: OissRecord<EvidenceData>;
  /** What the model saw, as an Annotation on the shelf reads it checks. */
  annotation: OissRecord<AnnotationData>;
}

export const secondLookDay = (f: DayFiles) => `${f.store}|${f.date}|${f.seed}`;

/** The records of every second look taken on this day, added to the day's own. */
export function withSecondLooks(files: DayFiles, looks: SecondLook[]): DayFiles {
  const here = looks.filter((l) => l.day === secondLookDay(files));
  if (!here.length) return files;
  const r = files.records;
  return { ...files, records: { ...r, annotations: [...(r.annotations ?? []), ...here.map((l) => l.annotation)], evidence: [...(r.evidence ?? []), ...here.flatMap((l) => (l.evidence ? [l.evidence] : []))] } };
}

/** Store time t, in seconds since midnight, as an ISO timestamp with the store's offset. */
function isoAt(day: IndexedDay, t: number): string {
  const offset = day.files.records.storeLayout.time.slice(19) || "Z";
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  const minutes = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return `${new Date(day.midnightMs + Math.round(t) * 1000 + minutes * 60_000).toISOString().slice(0, 19)}${offset}`;
}

/** Asks the site's second look function about a frame and the close-up of its outlined facing. */
export async function askSecondLook(input: SecondLookInput, url = "/api/second-look"): Promise<SecondLookReply> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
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
  return lookRecords(day, { facing: day.facings[d.facing]!.facing.id, t, reply, seq, camera: d.other.data.location.camera, shelf: d.robot.data.location.shelf, lookedAgainAt: [d.robot.id, d.other.id], since: d.t });
}

export interface LookRecordsInput {
  /** The facing id. */
  facing: string;
  /** When the model looked, in store seconds. */
  t: number;
  reply: SecondLookReply;
  /** The look's number on this day, for its record ids. */
  seq: number;
  /** The shelf camera the frame is from, when one watches the facing. */
  camera?: string;
  shelf?: string;
  /** The shelf reads the look checks: what its Annotation comments on. At least one. */
  lookedAgainAt: string[];
  /** When the read it checks was made: the cross-check reads only what came after. */
  since: number;
  /** An Evidence record the model read again, instead of a fresh frame: the Annotation cites it, and no frame record is made. */
  looked?: OissRecord<EvidenceData>;
}

const V03 = "https://raw.githubusercontent.com/bcyong/oiss/v0.3/schemas/v0.3/";

/**
 * A look's records: an Annotation on the shelf reads it checks, with what the model saw, and the fresh frame as
 * Evidence, unless it read evidence already in the records. The Annotation never becomes the facing's status:
 * the facing keeps the status its own reads give it, and the look shows beside them.
 */
export function lookRecords(day: IndexedDay, o: LookRecordsInput): SecondLook {
  const index = day.facingById.get(o.facing);
  if (index === undefined) throw new Error(`There is no facing ${o.facing} in the store layout.`);
  if (!o.lookedAgainAt.length) throw new Error(`There is no shelf read of ${o.facing} for the look to check.`);
  const v = day.facings[index]!;
  const files = day.files;
  const store = files.store;
  const date = files.date.replace(/-/g, "");
  const n = String(o.seq).padStart(3, "0");
  const at = Math.floor(o.t);
  const time = isoAt(day, at);
  const window = o.looked?.data.window ?? { start: isoAt(day, at - 10), end: time };
  const reads = o.lookedAgainAt.map((id) => day.byId.get(id)).filter((r): r is OissRecord<ShelfObservationData> => r?.type === "oiss.ShelfObservation");
  const shelf = o.shelf ?? reads[0]?.data.location.shelf ?? v.statusObs.at(-1)?.data.location.shelf ?? "";
  const location = { zone: v.zone, fixture: v.fixture.id, shelf, facing: v.facing.id };
  const provenance = { system: "Second look (in-house)", sourceKind: "vision_model", model: { name: o.reply.model }, synthetic: true };
  const source = `urn:oiss:${store}:second-look`;
  const retain = new Date(Date.parse(`${files.date}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
  const envelope = { specversion: "1.0" as const, source, time, datacontenttype: "application/json", oissversion: "0.3", oissstore: store };
  const evidenceId = o.looked?.id ?? `ev-${date}-look-${n}`;
  const evidence: OissRecord<EvidenceData> | undefined = o.looked
    ? undefined
    : {
        ...envelope,
        id: evidenceId,
        type: "oiss.Evidence",
        subject: evidenceId,
        dataschema: `${V03}evidence.schema.json`,
        oissprivacy: "restricted",
        data: { provenance, window, location: { ...location, ...(o.camera ? { camera: o.camera } : {}) }, mediaType: "image/jpeg", uri: `evidence/${files.date}/${evidenceId}.jpg`, redaction: "cropped_to_shelf", retainUntil: `${retain}T00:00:00${time.slice(19)}`, accessRoles: ["store_manager", "department_manager"] },
      };
  // Whether the look agrees with what it checks; left out when the reads it checks disagree with each other.
  const statuses = new Set(reads.map((r) => r.data.status).filter(Boolean));
  const agrees = statuses.size === 1 ? statuses.has(o.reply.status) : undefined;
  const annotation: OissRecord<AnnotationData> = {
    ...envelope,
    id: `an-${date}-look-${n}`,
    type: "oiss.Annotation",
    subject: o.lookedAgainAt[0]!,
    dataschema: `${V03}annotation.schema.json`,
    // At least as private as the reads it comments on.
    oissprivacy: reads.some((r) => r.oissprivacy === "restricted") ? "restricted" : "operational",
    data: {
      provenance,
      window,
      location,
      about: o.lookedAgainAt,
      kind: "second_look",
      finding: { status: o.reply.status },
      ...(agrees === undefined ? {} : { agrees }),
      note: o.reply.reason.slice(0, 500) || "The model gave no reason.",
      confidence: o.reply.confidence,
      evidence: [evidenceId],
      extensions: { [SECOND_LOOK_EXTENSION]: { data: { crossCheck: crossCheckFacing(day, { facing: index, since: o.since, lookedAgainAt: o.lookedAgainAt }, at, o.reply.status) } } },
    },
  };
  return { day: secondLookDay(files), evidence, annotation };
}

/** Draws the frame, asks the model about it, and returns the second look's records. */
export async function takeSecondLook(day: IndexedDay, d: Disagreement, t: number, seq: number, ask = askSecondLook): Promise<SecondLook> {
  const v = day.facings[d.facing]!;
  const picture = await shelfPicture(day.files, v.facing.id, t);
  if (!picture) throw new Error("Couldn't draw a frame of that facing.");
  const item = day.items.get(v.facing.gtin);
  const reply = await ask({ image: picture.url, closeUp: picture.closeUp, item: item?.name ?? v.facing.gtin, category: item?.category ?? "Grocery" });
  return secondLookRecords(day, d, t, reply, seq);
}

/** The facing's newest shelf-camera report, for the camera a fresh frame of it comes from. */
function cameraOf(day: IndexedDay, facing: number): string | undefined {
  const v = day.facings[facing]!;
  for (let i = v.obs.length - 1; i >= 0; i--) if (isCamera(v.obs[i]!) && v.obs[i]!.data.location.camera) return v.obs[i]!.data.location.camera;
  return undefined;
}

/**
 * One look an agent asked for: the model reads a picture of the target's facing, and the verdict comes back as
 * records that check the target's shelf read. `picture` is a fresh frame, or the image of the target's evidence.
 */
export async function lookAt(day: IndexedDay, target: LookTarget, t: number, seq: number, picture: { image: string; closeUp?: string }, ask = askSecondLook): Promise<LookOutcome> {
  try {
    const index = day.facingById.get(target.facing);
    if (index === undefined) return { target, ok: false, error: `There is no facing ${target.facing} in the store layout.` };
    const v = day.facings[index]!;
    const item = day.items.get(v.facing.gtin);
    const reply = await ask({ image: picture.image, ...(picture.closeUp ? { closeUp: picture.closeUp } : {}), item: item?.name ?? v.facing.gtin, category: item?.category ?? "Grocery" });
    const read = target.record ? day.byId.get(target.record) : undefined;
    if (!read) return { target, ok: false, error: "There is no shelf read of that facing for the look to check." };
    const looked = target.evidence ? day.evidence.get(target.evidence) : undefined;
    const records = lookRecords(day, { facing: target.facing, t, reply, seq, camera: looked ? undefined : cameraOf(day, index), lookedAgainAt: [read.id], since: secondsOf(day, read.time), ...(looked ? { looked } : {}) });
    return { target, ok: true, reply, annotation: records.annotation, ...(records.evidence ? { evidence: records.evidence } : {}) };
  } catch (err) {
    return { target, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** A fresh look at a facing of the simulated store: draws the frame its shelf camera would take now, and asks the model. */
export async function lookAtShelf(day: IndexedDay, target: LookTarget, t: number, seq: number, ask = askSecondLook): Promise<LookOutcome> {
  const picture = await shelfPicture(day.files, target.facing, t).catch(() => null);
  if (!picture) return { target, ok: false, error: "Couldn't draw a frame of that facing." };
  return lookAt(day, target, t, seq, { image: picture.url, closeUp: picture.closeUp }, ask);
}

