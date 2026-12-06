import { clock, itemAt, lastAtOrBefore, secondsOf, type IndexedDay } from "../day.ts";
import { TASK_KIND, typeName } from "../describe.ts";
import { feedsAt, inventoryAt, soldBy } from "../reference.ts";
import { RECORD_LISTS, type AnyRecord, type EvidenceData, type IncidentData, type ItemData, type OissRecord, type ShelfObservationData, type TaskData, type TaskKind, type ZoneMetricData } from "../oiss.ts";
import { MAX_LOOKS, type LookTarget } from "./look.ts";
import { visionModelName } from "./secondLookShared.ts";
import { getRecord, type Proposal, type ToolArgs, type ToolContext, type ToolResult } from "./tools.ts";

/**
 * The records agent's tools, for the Explorer. They know only what the OISS spec defines: record types and their
 * fields, the StoreLayout's zones, fixtures, shelves and facings, and how records link (subject, basedOn, evidence).
 * They assume nothing about a particular store: no zone names, opening hours, teams, staffing rules, vendors or
 * other stores. A figure the records don't give is reported as not given, never as zero.
 */

const TYPES = ["StoreLayout", ...Object.keys(RECORD_LISTS).map((t) => t.replace(/^oiss\./, ""))];
/** The Task kinds the spec's vocabulary lists. */
export const SPEC_TASK_KINDS: TaskKind[] = ["replenish", "recover", "fix_shelf_tag", "go_back", "open_lane", "review_exception", "cleanup", "other"];
const OPEN_TASK = new Set(["open", "assigned", "in_progress"]);

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const limitOf = (v: unknown, fallback = 10) => (typeof v === "number" && Number.isFinite(v) ? Math.max(1, Math.min(25, Math.floor(v))) : fallback);
const fullType = (v: unknown) => {
  const s = str(v);
  if (!s) return "";
  const bare = s.replace(/^oiss\./, "");
  return TYPES.find((t) => t.toLowerCase() === bare.toLowerCase()) ? `oiss.${TYPES.find((t) => t.toLowerCase() === bare.toLowerCase())}` : s;
};

/** A time of day the model gives, "13:05" or "1:05 PM", in seconds since midnight; undefined if it isn't one. */
export function parseClock(v: unknown): number | undefined {
  const m = /^\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m\.?)?\s*$/i.exec(str(v));
  if (!m) return undefined;
  let h = Number(m[1]);
  const ap = m[4]?.toLowerCase()[0];
  if (ap === "p" && h < 12) h += 12;
  if (ap === "a" && h === 12) h = 0;
  return h < 24 && Number(m[2]) < 60 ? h * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0) : undefined;
}

/** Every record that has arrived by t, oldest first. */
function arrived(day: IndexedDay, t: number): AnyRecord[] {
  return day.stream.slice(0, lastAtOrBefore(day.streamTimes, t) + 1);
}

const locationOf = (r: AnyRecord) => (r.data as { location?: Record<string, string> }).location;

/** What an agent needs of a record in a list: what, when, where, and the fields that say what it found. */
function row(day: IndexedDay, r: AnyRecord): Record<string, unknown> {
  const base = { id: r.id, type: typeName(r.type), time: clock(secondsOf(day, r.time)), location: locationOf(r) };
  switch (r.type) {
    case "oiss.ShelfObservation": {
      const d = (r as OissRecord<ShelfObservationData>).data;
      return { ...base, status: d.status, fillLevel: d.fillLevel, flags: d.flags, tagPrice: d.tagPrice, observedGtin: d.observedGtin, confidence: d.confidence, evidence: d.evidence };
    }
    case "oiss.ZoneMetric": {
      const d = (r as OissRecord<ZoneMetricData>).data;
      return { ...base, window: `${clock(secondsOf(day, d.window.start))} to ${clock(secondsOf(day, d.window.end))}`, metrics: d.metrics };
    }
    case "oiss.Task": {
      const d = (r as OissRecord<TaskData>).data;
      return { ...base, subject: r.subject, kind: d.kind, state: d.state, title: d.title, assignedTo: d.assignedTo, approvedBy: d.approval?.approvedBy, basedOn: d.basedOn, outcome: d.resolution?.outcome };
    }
    case "oiss.Incident": {
      const d = (r as OissRecord<IncidentData>).data;
      return { ...base, subject: r.subject, incidentType: d.incidentType, status: d.status, confidence: d.confidence, evidence: d.evidence };
    }
    case "oiss.Evidence": {
      const d = r.data as { mediaType?: string; uri?: string };
      return { ...base, mediaType: d.mediaType, uri: d.uri };
    }
    case "oiss.Annotation": {
      const d = r.data as { about?: string[]; kind?: string; finding?: { status?: string }; agrees?: boolean; note?: string };
      return { ...base, about: d.about, kind: d.kind, found: d.finding?.status, agrees: d.agrees, note: d.note };
    }
    case "oiss.ShopperPath":
      // An anonymous path: where it was, never its points.
      return { ...base, privacy: "A shopper path; its points are left out." };
    default:
      return base;
  }
}

/** Latest version of each subject (a Task or Incident changes by new records with the same subject). */
function latestBySubject<R extends AnyRecord>(records: R[]): R[] {
  const by = new Map<string, R>();
  for (const r of records) by.set(r.subject ?? r.id, r);
  return [...by.values()];
}

const countBy = <T,>(xs: T[], key: (x: T) => string | undefined) => {
  const out: Record<string, number> = {};
  for (const x of xs) {
    const k = key(x) ?? "not given";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

function overview(day: IndexedDay, t: number): ToolResult {
  const rs = arrived(day, t);
  const all = day.stream.length;
  const layout = day.files.records.storeLayout.data;
  const content = rs.filter((r) => r.type !== "oiss.StoreLayout");
  const sources = countBy(rs, (r) => (r.data as { provenance?: { system?: string } }).provenance?.system ?? r.source);
  return {
    asOf: clock(t),
    store: { id: day.files.store, name: layout.store?.name, timezone: layout.store?.timezone, date: day.files.date },
    recordsArrived: rs.length,
    recordsLaterToday: all - rs.length,
    byType: countBy(rs, (r) => typeName(r.type)),
    first: content[0] ? clock(secondsOf(day, content[0].time)) : undefined,
    last: content.at(-1) ? clock(secondsOf(day, content.at(-1)!.time)) : undefined,
    sources,
    versions: countBy(rs, (r) => r.oissversion),
    layout: {
      zones: layout.zones.map((z) => ({ id: z.id, name: z.name, kind: z.kind })),
      fixtures: layout.fixtures.length,
      facings: layout.facings.length,
      cameras: layout.cameras.length,
      itemMaster: day.items.size ? `${day.items.size} items` : "none loaded: items are known by GTIN only",
    },
    note: "Counts are of records that have arrived by asOf. A record type or source with no records gives no information about its subject; say so rather than reading it as none.",
  };
}

function matches(r: AnyRecord, a: ToolArgs): boolean {
  const loc = locationOf(r) ?? {};
  for (const k of ["zone", "fixture", "shelf", "facing", "camera"] as const) {
    const want = str(a[k]);
    if (want && loc[k] !== want) return false;
  }
  const d = r.data as unknown as Record<string, unknown>;
  for (const k of ["status", "state", "kind", "incidentType"] as const) {
    const want = str(a[k]);
    if (want && String(d[k] ?? "") !== want) return false;
  }
  const source = str(a.source).toLowerCase();
  if (source && !`${r.source} ${(d.provenance as { system?: string } | undefined)?.system ?? ""}`.toLowerCase().includes(source)) return false;
  return true;
}

function findRecords(day: IndexedDay, t: number, a: ToolArgs): ToolResult {
  const type = fullType(a.type);
  const since = parseClock(a.since);
  const until = parseClock(a.until);
  const found = arrived(day, t).filter((r) => (!type || r.type === type) && matches(r, a) && (since === undefined || secondsOf(day, r.time) >= since) && (until === undefined || secondsOf(day, r.time) <= until));
  const n = limitOf(a.limit);
  return {
    asked: Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== "")),
    total: found.length,
    shown: Math.min(n, found.length),
    newestFirst: found.slice(-n).reverse().map((r) => row(day, r)),
    note: found.length > n ? `Only the ${n} newest of ${found.length} are shown; the total covers them all.` : undefined,
  };
}

function latestState(day: IndexedDay, t: number, a: ToolArgs): ToolResult {
  const of = str(a.of) || "facing";
  const rs = arrived(day, t);
  const n = limitOf(a.limit);
  const zone = str(a.zone);
  const status = str(a.status) || str(a.state);
  if (of === "facing") {
    const latest = new Map<string, OissRecord<ShelfObservationData>>();
    for (const r of rs) if (r.type === "oiss.ShelfObservation" && (r as OissRecord<ShelfObservationData>).data.status) latest.set(locationOf(r)!.facing!, r as OissRecord<ShelfObservationData>);
    const facingsInLayout = day.files.records.storeLayout.data.facings.length;
    const list = [...latest.values()].filter((r) => !zone || r.data.location.zone === zone);
    const shown = list.filter((r) => !status || r.data.status === status).sort((x, y) => Date.parse(y.time) - Date.parse(x.time));
    return {
      of: "facing",
      asOf: clock(t),
      facingsInLayout,
      facingsRead: latest.size,
      facingsNeverRead: facingsInLayout ? Math.max(0, facingsInLayout - latest.size) : undefined,
      byStatus: countBy(list, (r) => r.data.status),
      rows: shown.slice(0, n).map((r) => ({ ...row(day, r), item: itemAt(day, day.facings[day.facingById.get(r.data.location.facing) ?? -1]?.facing.gtin ?? "", t)?.name })),
      note: "Each facing's latest ShelfObservation that reports a status. A facing never read has no status: unknown, not in stock.",
    };
  }
  if (of === "zone") {
    const latest = new Map<string, OissRecord<ZoneMetricData>>();
    for (const r of rs) if (r.type === "oiss.ZoneMetric") latest.set(locationOf(r)!.zone!, r as OissRecord<ZoneMetricData>);
    const zones = day.files.records.storeLayout.data.zones;
    return {
      of: "zone",
      asOf: clock(t),
      rows: [...latest.values()].filter((r) => !zone || r.data.location.zone === zone).slice(0, n).map((r) => ({ ...row(day, r), zoneName: zones.find((z) => z.id === r.data.location.zone)?.name, zoneKind: zones.find((z) => z.id === r.data.location.zone)?.kind })),
      zonesWithoutMetrics: zones.filter((z) => !latest.has(z.id)).map((z) => z.id),
      note: "Each zone's latest ZoneMetric. A metric a record leaves out isn't given; never read it as zero.",
    };
  }
  if (of === "task" || of === "incident") {
    const type = of === "task" ? "oiss.Task" : "oiss.Incident";
    const latest = latestBySubject(rs.filter((r) => r.type === type)).filter((r) => !zone || locationOf(r)?.zone === zone);
    const key = (r: AnyRecord) => (r.data as { state?: string; status?: string })[of === "task" ? "state" : "status"];
    const shown = latest.filter((r) => !status || key(r) === status || (status === "open" && of === "task" && OPEN_TASK.has(String(key(r)))));
    return { of, asOf: clock(t), total: latest.length, [of === "task" ? "byState" : "byStatus"]: countBy(latest, key), rows: shown.slice(-n).reverse().map((r) => row(day, r)), note: `Each ${of}'s latest record by subject.${of === "task" ? " Open means open, assigned or in progress." : ""}` };
  }
  return { error: 'of must be "facing", "zone", "task" or "incident".' };
}

function metricSeries(day: IndexedDay, t: number, a: ToolArgs): ToolResult {
  const zone = str(a.zone);
  if (!zone) return { error: "Give a zone id, from records_overview or layout_lookup." };
  const metric = str(a.metric);
  const since = parseClock(a.since);
  const until = parseClock(a.until);
  const rs = arrived(day, t).filter((r): r is OissRecord<ZoneMetricData> => r.type === "oiss.ZoneMetric" && locationOf(r)?.zone === zone && (since === undefined || secondsOf(day, r.time) >= since) && (until === undefined || secondsOf(day, r.time) <= until));
  if (!rs.length) return { zone, total: 0, note: `No ZoneMetric for zone ${zone} has arrived in that time.` };
  const names = metric ? [metric] : [...new Set(rs.flatMap((r) => Object.keys(r.data.metrics ?? {})))];
  const stats = Object.fromEntries(
    names.map((m) => {
      const vals = rs.map((r) => (r.data.metrics as Record<string, unknown>)[m]).filter((v): v is number => typeof v === "number");
      return [m, vals.length ? { records: vals.length, min: Math.min(...vals), max: Math.max(...vals), mean: Math.round((vals.reduce((x, y) => x + y, 0) / vals.length) * 10) / 10, latest: vals.at(-1) } : { records: 0, note: "not given in these records" }];
    }),
  );
  const n = limitOf(a.limit, 12);
  return {
    zone,
    from: clock(secondsOf(day, rs[0]!.data.window.start)),
    to: clock(secondsOf(day, rs.at(-1)!.data.window.end)),
    total: rs.length,
    stats,
    latestRows: rs.slice(-n).map((r) => ({ id: r.id, window: `${clock(secondsOf(day, r.data.window.start))} to ${clock(secondsOf(day, r.data.window.end))}`, metrics: metric ? { [metric]: (r.data.metrics as Record<string, unknown>)[metric] } : r.data.metrics })),
    note: "stats are worked out over every record in the window; a record that leaves a metric out doesn't count toward it.",
  };
}

function layoutLookup(day: IndexedDay, a: ToolArgs): ToolResult {
  const l = day.files.records.storeLayout.data;
  const zone = str(a.zone);
  const kind = str(a.kind).toLowerCase();
  const q = str(a.query).toLowerCase();
  const n = limitOf(a.limit);
  const zones = l.zones.filter((z) => (!zone || z.id === zone) && (!kind || z.kind.toLowerCase() === kind) && (!q || `${z.id} ${z.name}`.toLowerCase().includes(q)));
  const fixtures = l.fixtures.filter((f) => (!zone || f.zone === zone) && (!kind || f.kind.toLowerCase() === kind) && (!q || f.id.toLowerCase().includes(q)));
  const shelves = new Map(l.shelves.map((s) => [s.id, s]));
  const fixtureZone = new Map(l.fixtures.map((f) => [f.id, f.zone]));
  const facings = l.facings
    .map((f) => ({ id: f.id, shelf: f.shelf, fixture: shelves.get(f.shelf)?.fixture, zone: fixtureZone.get(shelves.get(f.shelf)?.fixture ?? ""), gtin: f.gtin, item: day.items.get(f.gtin)?.name }))
    .filter((f) => (!zone || f.zone === zone) && (!q || `${f.id} ${f.gtin} ${f.item ?? ""}`.toLowerCase().includes(q)));
  return {
    zones: zones.slice(0, 25).map((z) => ({ id: z.id, name: z.name, kind: z.kind })),
    fixtures: { total: fixtures.length, shown: fixtures.slice(0, n).map((f) => ({ id: f.id, kind: f.kind, zone: f.zone })) },
    facings: { total: facings.length, shown: (q || zone ? facings : []).slice(0, n) },
    cameras: l.cameras.filter((c) => !zone || (c as { zone?: string }).zone === zone).length,
    note: q || zone ? undefined : "Give a zone or a query to list facings.",
  };
}

function taskHistory(day: IndexedDay, t: number, a: ToolArgs): ToolResult {
  const subject = str(a.subject) || ((day.byId.get(str(a.id)) as AnyRecord | undefined)?.subject ?? "");
  if (!subject) return { error: "Give a task's subject, or the id of one of its records." };
  const versions = arrived(day, t).filter((r) => r.type === "oiss.Task" && r.subject === subject);
  if (!versions.length) return { error: `No Task with subject ${subject} has arrived by ${clock(t)}.` };
  return { subject, versions: versions.map((r) => row(day, r)), note: "Every record of this task, oldest first: each is a change to it." };
}

/** Where a generic proposal is: a facing, a fixture or a zone of the StoreLayout, with what contains it. */
function placeOf(day: IndexedDay, a: { facing?: string; fixture?: string; zone?: string }): { location: TaskData["location"]; name: string } | string {
  const l = day.files.records.storeLayout.data;
  if (a.facing) {
    const f = l.facings.find((x) => x.id === a.facing);
    if (!f) return `There is no facing ${a.facing} in the StoreLayout.`;
    const shelf = l.shelves.find((s) => s.id === f.shelf);
    const fixture = l.fixtures.find((x) => x.id === shelf?.fixture);
    return { location: { zone: fixture?.zone, fixture: fixture?.id, shelf: shelf?.id, facing: f.id }, name: day.items.get(f.gtin)?.name ?? `facing ${f.id}` };
  }
  if (a.fixture) {
    const fixture = l.fixtures.find((x) => x.id === a.fixture);
    return fixture ? { location: { zone: fixture.zone, fixture: fixture.id }, name: `fixture ${fixture.id}` } : `There is no fixture ${a.fixture} in the StoreLayout.`;
  }
  if (a.zone) {
    const zone = l.zones.find((z) => z.id === a.zone);
    return zone ? { location: { zone: zone.id }, name: zone.name } : `There is no zone ${a.zone} in the StoreLayout.`;
  }
  return "Give the facing, fixture or zone the task is for.";
}

const TASK_TITLE: Record<TaskKind, string> = {
  replenish: "Replenish",
  recover: "Recover",
  fix_shelf_tag: "Fix the shelf tag at",
  go_back: "Clear a go-back from",
  open_lane: "Open another lane at",
  review_exception: "Review the exception at",
  cleanup: "Clean up",
  other: "Look into",
};

export type GenericDecision = { decision: "proposed"; proposal: Proposal } | { decision: "rejected"; reason: string; openTask?: string };

/**
 * Whether a task may go to the person approving it, by rules any OISS store shares: a kind the spec lists, a place
 * in the StoreLayout, a record that shows why and has arrived, and no task of that kind already open there. The
 * title is written here, never by the model. No team is named: the records don't say who would do it.
 */
export function decideGenericTask(day: IndexedDay, t: number, a: ToolArgs): GenericDecision {
  const kind = str(a.kind) as TaskKind;
  if (!SPEC_TASK_KINDS.includes(kind)) return { decision: "rejected", reason: `A task's kind must be one the spec lists: ${SPEC_TASK_KINDS.join(", ")}.` };
  const place = placeOf(day, { facing: str(a.facing) || undefined, fixture: str(a.fixture) || undefined, zone: str(a.zone) || undefined });
  if (typeof place === "string") return { decision: "rejected", reason: place };
  const basedOn = str(a.basedOn);
  const why = day.byId.get(basedOn) as AnyRecord | undefined;
  if (!why || why.type === "oiss.StoreLayout" || secondsOf(day, why.time) > t) return { decision: "rejected", reason: `Base the task on a record that has arrived by ${clock(t)}, by its id; ${basedOn ? `${basedOn} hasn't` : "none was given"}.` };
  const at = place.location;
  const samePlace = (r: OissRecord<TaskData>) => {
    const l = r.data.location;
    return at.facing ? l.facing === at.facing : at.fixture ? l.fixture === at.fixture && !l.facing : l.zone === at.zone && !l.fixture && !l.facing;
  };
  const open = latestBySubject(arrived(day, t).filter((r): r is OissRecord<TaskData> => r.type === "oiss.Task")).find((r) => r.data.kind === kind && OPEN_TASK.has(r.data.state) && samePlace(r));
  if (open) return { decision: "rejected", reason: `A ${TASK_KIND[kind].toLowerCase()} task for ${place.name} is already ${open.data.state.replaceAll("_", " ")}.`, openTask: open.id };
  return { decision: "proposed", proposal: { kind, facing: at.facing ?? "", location: at, title: `${TASK_TITLE[kind]} ${place.name}`, assignedTo: "", team: "", basedOn } };
}

function proposeGenericTask(day: IndexedDay, t: number, a: ToolArgs): ToolResult {
  const d = decideGenericTask(day, t, a);
  if (d.decision === "rejected") return { decision: "rejected", reason: d.reason, ...(d.openTask ? { openTask: d.openTask } : {}), answer: `Not proposed: ${d.reason}` };
  return { decision: "proposed", proposal: d.proposal, answer: `Proposed "${d.proposal.title}". The page shows it with an Approve button; approving adds the Task record.` };
}

/** Why an Evidence record's image can't be looked at, or undefined when it can: a still image of one facing in the layout. */
function notLookable(day: IndexedDay, ev: OissRecord<EvidenceData>): string | undefined {
  if (!ev.data.mediaType.startsWith("image/")) return `It is a ${ev.data.mediaType} clip; only still images of a shelf are looked at.`;
  if (!ev.data.location.facing) return "It isn't an image of a shelf facing; only images of a shelf facing are looked at, never images of people.";
  if (!day.facingById.has(ev.data.location.facing)) return `Its facing ${ev.data.location.facing} isn't in the StoreLayout.`;
  return undefined;
}


/**
 * What look_at_evidence looks at: the image of the Evidence record named, or the one the ShelfObservation named
 * cites; with no id, the images behind the latest out-of-stock reads, then low-stock ones, newest first.
 */
export function evidenceLookTargets(day: IndexedDay, t: number, args: ToolArgs): { targets: LookTarget[]; refused: { id: string; reason: string }[] } {
  const id = str(args.id);
  const refused: { id: string; reason: string }[] = [];
  const has = (r: AnyRecord | undefined) => !!r && secondsOf(day, r.time) <= t;
  const imageOf = (obs: OissRecord<ShelfObservationData>) => (obs.data.evidence ?? []).map((e) => day.evidence.get(e)).find((ev): ev is OissRecord<EvidenceData> => !!ev && has(ev) && !notLookable(day, ev));
  if (id) {
    const r = day.byId.get(id);
    if (!has(r)) return { targets: [], refused: [{ id, reason: "No record with this id has arrived by now." }] };
    if (r!.type === "oiss.Evidence") {
      const ev = r as OissRecord<EvidenceData>;
      const why = notLookable(day, ev);
      if (why) return { targets: [], refused: [{ id, reason: why }] };
      // The latest read that cites this image, which the look checks.
      const cites = arrived(day, t).filter((x): x is OissRecord<ShelfObservationData> => x.type === "oiss.ShelfObservation" && !!(x as OissRecord<ShelfObservationData>).data.evidence?.includes(id)).at(-1);
      return { targets: [{ facing: ev.data.location.facing!, evidence: id, ...(cites ? { record: cites.id } : {}) }], refused };
    }
    if (r!.type === "oiss.ShelfObservation") {
      const obs = r as OissRecord<ShelfObservationData>;
      const ev = imageOf(obs);
      if (!ev) return { targets: [], refused: [{ id, reason: obs.data.evidence?.length ? "None of the Evidence it cites is a still image of a shelf facing that has arrived by now." : "It cites no Evidence." }] };
      return { targets: [{ facing: ev.data.location.facing!, evidence: ev.id, record: obs.id }], refused };
    }
    return { targets: [], refused: [{ id, reason: `It is a ${typeName(r!.type)}; give an Evidence or ShelfObservation id.` }] };
  }
  const found: { at: number; out: boolean; target: LookTarget }[] = [];
  for (const v of day.facings) {
    const i = lastAtOrBefore(v.statusTimes, t);
    const obs = i < 0 ? undefined : v.statusObs[i];
    if (!obs || (obs.data.status !== "out_of_stock" && obs.data.status !== "low_stock")) continue;
    const ev = imageOf(obs);
    if (ev) found.push({ at: v.statusTimes[i]!, out: obs.data.status === "out_of_stock", target: { facing: v.facing.id, evidence: ev.id, record: obs.id } });
  }
  // Out of stock first, then low stock, each newest first.
  return { targets: found.sort((a, b) => Number(b.out) - Number(a.out) || b.at - a.at).slice(0, MAX_LOOKS).map((f) => f.target), refused };
}

/** What each look at an image saw, beside the record that cited the image. */
function lookAtEvidence(day: IndexedDay, ctx: ToolContext): ToolResult {
  const run = ctx.looks;
  if (!run) return { error: "The page didn't take any looks." };
  const looks = run.outcomes.map((o) => {
    const ev = o.target.evidence ? day.evidence.get(o.target.evidence) : undefined;
    const read = o.target.record ? (day.byId.get(o.target.record) as OissRecord<ShelfObservationData> | undefined) : undefined;
    const base = {
      evidence: o.target.evidence,
      image: ev && { mediaType: ev.data.mediaType, takenAt: clock(secondsOf(day, ev.data.window.end)), location: ev.data.location },
      recordChecked: read && { id: read.id, time: clock(secondsOf(day, read.time)), source: read.data.provenance.system, status: read.data.status },
    };
    if (!o.ok) return { ...base, look: "failed", why: o.error };
    return { ...base, look: { id: o.annotation.id, model: visionModelName(o.reply.model), status: o.reply.status, confidence: o.reply.confidence, reason: o.reply.reason, agreesWithRecord: read?.data.status ? read.data.status === o.reply.status : undefined } };
  });
  const taken = run.outcomes.filter((o) => o.ok).length;
  const differ = looks.filter((l) => typeof l.look === "object" && l.look.agreesWithRecord === false).length;
  const nothing = !run.outcomes.length && !run.refused.length ? "No out-of-stock or low-stock ShelfObservation cites a still image of its facing, so there was nothing to look at." : undefined;
  return {
    answer: nothing ?? [taken ? `A vision model read ${taken} image${taken === 1 ? "" : "s"} again; ${differ ? `${differ} ${differ === 1 ? "doesn't" : "don't"} match the record that cited ${differ === 1 ? "it" : "them"}` : "each matches the record that cited it"}.` : "No image could be read.", run.skipped.length ? `${run.skipped.length} more left out: a question takes at most ${MAX_LOOKS} looks.` : ""].filter(Boolean).join(" "),
    looks,
    refused: run.refused.length ? run.refused : undefined,
    note: "look.id is the Annotation the look added on the record it checked, which cites the same Evidence and leaves that record standing. It is one more read of the same image, not proof: when it doesn't match, a person should check the image.",
  };
}

/** The store's reference records as of t: its StoreProfile, items with price, stock and sales, or feed coverage. */
function storeReference(day: IndexedDay, t: number, a: ToolArgs): ToolResult {
  const of = str(a.of);
  const tMs = day.midnightMs + t * 1000;
  const has = (r: AnyRecord) => secondsOf(day, r.time) <= t;
  const r = day.files.records;
  if (of === "store") {
    const profile = [...(r.storeProfiles ?? [])].filter(has).at(-1);
    if (!profile) return { answer: "The records include no StoreProfile, so they don't give the store's hours, teams, lanes or rules." };
    const d = profile.data;
    return { record: profile.id, hours: d.hours, exceptions: d.exceptions, teams: d.teams, checkout: d.checkout, rules: d.rules };
  }
  if (of === "feeds") {
    const feeds = feedsAt(r.feedStatuses, tMs);
    if (!feeds.length) return { answer: "The records include no FeedStatus, so they don't say what each feed covered: no reads from a place may mean no problems or no data." };
    return { feeds: feeds.map((f) => ({ record: f.id, feed: f.subject, system: f.data.provenance.system, state: f.data.state, window: `${clock(secondsOf(day, f.data.window.start))} to ${clock(secondsOf(day, f.data.window.end))}`, coverage: f.data.coverage, outages: f.data.outages })) };
  }
  if (of === "item") {
    const q = str(a.query).toLowerCase();
    if (!q) return { error: "Give part of an item name, or a GTIN." };
    const items = [...(r.itemRecords ?? [])].filter(has);
    if (!items.length) return { answer: "The records include no Item records, so they don't say what items are or cost." };
    const latest = new Map<string, OissRecord<ItemData>>();
    for (const i of items) latest.set(i.data.gtin, i);
    const words = q.split(/\s+/).filter(Boolean);
    const found = [...latest.values()].filter((i) => i.data.gtin === q || words.every((w) => i.data.name.toLowerCase().includes(w)));
    const prices = (r.prices ?? []).filter(has);
    return {
      total: found.length,
      items: found.slice(0, limitOf(a.limit, 5)).map((i) => {
        const inEffect = prices.filter((p) => p.data.gtin === i.data.gtin && Date.parse(p.data.window.start) <= tMs && Date.parse(p.data.window.end) >= tMs);
        const inv = inventoryAt(day.inventory, i.data.gtin, tMs);
        const sold = soldBy(day.sales, i.data.gtin, tMs);
        return {
          record: i.id,
          gtin: i.data.gtin,
          name: i.data.name,
          department: i.data.department,
          category: i.data.category,
          active: i.data.active,
          prices: inEffect.map((p) => ({ record: p.id, type: p.data.priceType, amount: p.data.amount, promotion: p.data.promotion?.name })),
          inventory: inv && { record: inv.id, at: clock(secondsOf(day, inv.time)), backroom: inv.data.onHand.backroom, onOrder: inv.data.onOrder },
          sold: sold.records.length ? { units: sold.units, through: sold.through && clock(secondsOf(day, sold.through)) } : undefined,
        };
      }),
    };
  }
  return { error: "of must be store, item or feeds." };
}

/** Runs one of the records agent's tools. */
export function runRecordTool(day: IndexedDay, t: number, name: string, args: ToolArgs, ctx: ToolContext = {}): ToolResult {
  switch (name) {
    case "records_overview":
      return overview(day, t);
    case "find_records":
      return findRecords(day, t, args);
    case "get_record":
      return getRecord(day, t, args);
    case "latest_state":
      return latestState(day, t, args);
    case "metric_series":
      return metricSeries(day, t, args);
    case "layout_lookup":
      return layoutLookup(day, args);
    case "task_history":
      return taskHistory(day, t, args);
    case "look_at_evidence":
      return lookAtEvidence(day, ctx);
    case "store_reference":
      return storeReference(day, t, args);
    case "propose_task":
      return proposeGenericTask(day, t, args);
    default:
      return { error: `The Records Agent has no tool named ${name}.` };
  }
}
