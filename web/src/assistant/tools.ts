import { crossCheckOf } from "../crossCheck.ts";
import { isCamera, isLabel, isRobot, itemAt, priceOf, profileOfDay, zoneOfKind, disagreementsUpTo, groupDisagreements, secondLookAt, secondLookReason, incidentsUpTo, lastAtOrBefore, latestObservation, taskAt, tasksAt, zoneMetricAt, clock, secondsOf, type Disagreement, type FacingView, type IndexedDay, type TaskView } from "../day.ts";
import { assigneeName, checkoutName, INCIDENT_LABEL, INCIDENT_STATUS, money, observer, STATUS_LABEL, TASK_KIND, TASK_OUTCOME, TASK_STATE, zoneName } from "../describe.ts";
import type { AnyRecord, IncidentData, OissRecord, ShelfObservationData, TaskData, TaskKind } from "../oiss.ts";
import { effectivePrivacy } from "../versions.ts";
import { AGENTS, type AgentId, type ToolName } from "./agents.ts";
import type { ForecastRun } from "./forecast.ts";
import { MAX_LOOKS, type LookRun, type LookTarget } from "./look.ts";
import { runRecordTool } from "./recordTools.ts";
import { feedsAt, inventoryAt, ruleOf, soldBy, teamFor } from "../reference.ts";
import { visionModelName } from "./secondLookShared.ts";

/**
 * The assistant's tools. Each one reads the day's OISS records as they stood at time t, the demo's
 * playback time, and returns a small JSON object in retail terms with the id of every record it drew on,
 * so the answer can cite them. None of them changes anything: propose_task only checks a task and
 * hands it to the page, which shows it to the store manager to approve.
 *
 * Anything a manager acts on, such as a count, a status or a priority, is worked out here in code, and
 * the model only puts it into words. So where a status depends on comparing two records' times (a fix
 * marked done after a shelf read flagged it), the tool compares them and says so, and the model is
 * never left to infer it.
 *
 * Owners come from the records too. A row about a task names the team it is assigned to, and a row
 * with no task yet names the team the store's task system routes that kind of work to (routedTo), so
 * the model can say who would act or find out without making up a role.
 */

export type ToolArgs = Record<string, unknown>;
export type ToolResult = Record<string, unknown>;

const int = (v: unknown, def: number, max = 25) => {
  const n = typeof v === "number" ? Math.floor(v) : typeof v === "string" ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : def;
};
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const OPEN_STATES = new Set(["open", "assigned", "in_progress"]);
const STOCK_NOTE =
  "stock: backroom is the inventory system's count (inventoryRecord), onOrder a store order and when it's due, soldToday the units sold today. If a task was cancelled for no backroom stock but backroom says some, say the count needs checking. Use soldToday to rank empty shelves by lost sales, and onOrder to say an order is on the way.";
const DONE_STATES = new Set(["done", "verified"]);
const NO_REASON = "The record doesn't say why.";

/** The team a kind of work goes to, as the store's StoreProfile gives it; undefined when the records don't say. */
const routeId = (day: IndexedDay, t: number, kind: TaskData["kind"], department?: string): { id: string; name: string } | undefined => teamFor(profileOfDay(day, t), kind, department, kind === "open_lane" ? FRONT(day) : undefined);
const routedTo = (day: IndexedDay, t: number, kind: TaskData["kind"], department?: string) => routeId(day, t, kind, department)?.name;

/** Waits at or above this many seconds, with a staffed lane closed, call for another lane: the StoreProfile's open-lane rule, if it gives one. */
const openLaneSeconds = (day: IndexedDay, t: number) => {
  const rule = ruleOf(profileOfDay(day, t), "open-lane");
  return rule && rule.metric === "avgWaitSeconds" ? rule.threshold : undefined;
};

/** The staffed lanes' zone and the self-checkout zone, by their StoreLayout kind. A store without one has "" here, and no metrics. */
const FRONT = (day: IndexedDay) => zoneOfKind(day, "front_end") ?? "";
const SCO = (day: IndexedDay) => zoneOfKind(day, "self_checkout") ?? "";

/** Store time t as epoch milliseconds, for the reference records' timestamps. */
const msAt = (day: IndexedDay, t: number) => day.midnightMs + t * 1000;

/** What the inventory system and the POS say about an item by t: backroom units, any order due, and units sold so far. */
function stockOf(day: IndexedDay, gtin: string, t: number) {
  const inv = inventoryAt(day.inventory, gtin, msAt(day, t));
  const sold = soldBy(day.sales, gtin, msAt(day, t));
  if (!inv && !sold.records.length) return undefined;
  const order = inv?.data.onOrder?.[0];
  const dueDay = order?.due?.slice(0, 10);
  return {
    backroom: inv?.data.onHand.backroom,
    inventoryRecord: inv?.id,
    onOrder: order && `${order.units} due ${dueDay === day.files.date ? "today" : dueDay ? "on " + dueDay : ""} ${order.due ? clock(secondsOf(day, `${day.files.date}${order.due.slice(10)}`)) : ""}`.replace(/\s+/g, " ").trim(),
    soldToday: sold.records.length ? sold.units : undefined,
  };
}

/** How a task ended, from its resolution: "No backroom stock. The facing needs a store order." */
function outcomeText(d: TaskData): string | undefined {
  const r = d.resolution;
  return r && `${TASK_OUTCOME[r.outcome]}.${r.note ? ` ${r.note}` : ""}`;
}

/** Why a cancelled task was cancelled, from its resolution, or that the record doesn't say. */
const cancelReason = (d: TaskData) => outcomeText(d) ?? NO_REASON;

/** What an item is, and the price the register charges for it and whether it is on promotion at time t. */
function itemOf(day: IndexedDay, v: FacingView, t: number) {
  const it = itemAt(day, v.facing.gtin, t);
  const { price, promo } = priceOf(day, v.facing.gtin, t);
  return { item: it?.name ?? v.facing.gtin, gtin: v.facing.gtin, department: it?.department, promo: promo || undefined, priceAtRegister: price ? money(price) : undefined };
}

function where(day: IndexedDay, v: FacingView) {
  return { facing: v.facing.id, fixture: v.fixture.id, zone: zoneName(day, v.zone) };
}

/** A store task as it stands at time t. A verified task names the later record that confirmed the fix. */
function taskLine(day: IndexedDay, view: TaskView, t: number) {
  const r = taskAt(view, t);
  if (!r) return undefined;
  const res = r.data.resolution;
  const assignedTo = assigneeName(r.data.assignedTo) || undefined;
  return {
    id: r.id,
    kind: TASK_KIND[r.data.kind],
    state: TASK_STATE[r.data.state],
    title: r.data.title,
    assignedTo,
    routedTo: assignedTo ? undefined : routedTo(day, t, r.data.kind, departmentAt(day, r.data.location.facing, t)),
    raised: clock(view.times[0]!),
    changed: clock(changedAt(view, t)),
    confirmedBy: r.data.verification?.verifiedBy,
    outcome: res && TASK_OUTCOME[res.outcome],
    outcomeNote: res?.note,
    resolvedBy: res?.resolvedBy && assigneeName(res.resolvedBy),
    approvedBy: r.data.approval && assigneeName(r.data.approval.approvedBy),
  };
}

/** The department of the item on a facing. */
function departmentAt(day: IndexedDay, facing: string | undefined, t: number): string | undefined {
  const v = facing === undefined ? undefined : day.facings.find((f) => f.facing.id === facing);
  return v && itemAt(day, v.facing.gtin, t)?.department;
}

/** "assigned to Grocery team", or the state on its own. */
const stateWithTeam = (state: TaskData["state"], team?: string) => (state === "assigned" && team ? `assigned to ${team}` : TASK_STATE[state].toLowerCase());

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A task in a row about something else: just enough to cite it and say where it stands. */
const taskRef = (t?: ReturnType<typeof taskLine>) => t && { id: t.id, state: t.state, assignedTo: t.assignedTo, routedTo: t.routedTo, changed: t.changed, outcome: t.outcome };

const changedAt = (view: TaskView, t: number) => view.times[lastAtOrBefore(view.times, t)]!;

/** The latest task of a kind on a facing raised at or after `from` and by t. */
function latestTask(day: IndexedDay, facing: string, kind: TaskData["kind"], from: number, t: number): TaskView | undefined {
  return (day.tasksByFacing.get(facing) ?? []).filter((view) => view.versions[0]!.data.kind === kind && view.times[0]! >= from && view.times[0]! <= t).at(-1);
}

/** When the facing was last seen in stock: the start of the unbroken run of reads that don't say in stock. */
function notInStockSince(v: FacingView, t: number): number | undefined {
  let i = lastAtOrBefore(v.statusTimes, t);
  if (i < 0) return undefined;
  while (i > 0 && v.statusObs[i - 1]!.data.status !== "in_stock") i--;
  return v.statusTimes[i];
}

type ReplenishBucket = "noTask" | "taskOpen" | "doneNotConfirmed" | "cancelled";

/** Where replenishment stands for a facing that isn't in stock, from the tasks raised since it last was. */
function replenishment(day: IndexedDay, v: FacingView, t: number, gapStart: number, lastRead: number, status: string): { bucket: ReplenishBucket; status: string; task?: ReturnType<typeof taskLine> } {
  const view = latestTask(day, v.facing.id, "replenish", gapStart, t);
  const r = view && taskAt(view, t);
  if (!view || !r) return { bucket: "noTask", status: "No replenishment task since the facing was last in stock." };
  const task = taskLine(day, view, t);
  const at = changedAt(view, t);
  if (OPEN_STATES.has(r.data.state)) return { bucket: "taskOpen", status: `Replenishment task ${stateWithTeam(r.data.state, task?.assignedTo)}.`, task };
  if (r.data.state === "cancelled") return { bucket: "cancelled", status: `Replenishment task cancelled at ${clock(at)}. ${cancelReason(r.data)}`, task };
  if (lastRead > at) return { bucket: "doneNotConfirmed", status: `Replenishment task marked done at ${clock(at)}, but a later shelf read still shows it ${status.toLowerCase()}.`, task };
  return { bucket: "doneNotConfirmed", status: `Replenishment task marked done at ${clock(at)}; no shelf read since to confirm it.`, task };
}

/** When the facing's current status began: the first of the unbroken run of observations ending at t that report it. */
function since(v: FacingView, t: number): number | undefined {
  let i = lastAtOrBefore(v.statusTimes, t);
  if (i < 0) return undefined;
  const st = v.statusObs[i]!.data.status;
  while (i > 0 && v.statusObs[i - 1]!.data.status === st) i--;
  return v.statusTimes[i];
}

function trafficByZone(day: IndexedDay, t: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const zone of day.zones.keys()) out.set(zone, zoneMetricAt(day, zone, t)?.data.metrics.traffic ?? 0);
  return out;
}

function storeSummary(day: IndexedDay, t: number): ToolResult {
  let outOfStock = 0;
  let lowStock = 0;
  let notReadable = 0;
  let notYetObserved = 0;
  for (const v of day.facings) {
    const st = latestObservation(v, t)?.data.status;
    if (st === "out_of_stock") outOfStock++;
    else if (st === "low_stock") lowStock++;
    else if (st === "unknown") notReadable++;
    else if (!st) notYetObserved++;
  }
  const open: Record<string, number> = {};
  const doneNotConfirmed: Record<string, number> = {};
  const confirmed: Record<string, number> = {};
  const done: Record<string, number> = {};
  const cancelled: Record<string, number> = {};
  const cancelledWhy: Record<string, number> = {};
  for (const { latest } of tasksAt(day, t)) {
    const st = latest.data.state;
    const bucket = OPEN_STATES.has(st) ? open : st === "verified" ? confirmed : st === "cancelled" ? cancelled : latest.data.verification?.required ? doneNotConfirmed : done;
    const k = TASK_KIND[latest.data.kind];
    bucket[k] = (bucket[k] ?? 0) + 1;
    if (st === "cancelled") {
      const why = latest.data.resolution ? TASK_OUTCOME[latest.data.resolution.outcome] : "Reason not given";
      cancelledWhy[why] = (cancelledWhy[why] ?? 0) + 1;
    }
  }
  const incidents = incidentsUpTo(day.incidents, t);
  const reviews = { notReviewed: 0, reviewed: 0, reviewCancelled: 0 };
  const reviewFindings: Record<string, number> = {};
  for (const r of incidents) {
    const review = reviewOf(day, r, t);
    reviews[review.bucket]++;
    if (review.finding) reviewFindings[review.finding] = (reviewFindings[review.finding] ?? 0) + 1;
  }
  const front = zoneMetricAt(day, FRONT(day), t);
  const sco = zoneMetricAt(day, SCO(day), t);
  const lane = (r: typeof front, of: number) => r && { id: r.id, interval: intervalOf(day, r), inLine: r.data.metrics.queueLength, avgWaitSeconds: r.data.metrics.avgWaitSeconds, openLanes: r.data.metrics.openLanes, of };
  return {
    facings: day.facings.length,
    outOfStock,
    lowStock,
    notReadable,
    notYetObserved,
    openTasksByKind: open,
    doneNotYetConfirmedByKind: doneNotConfirmed,
    confirmedByKind: confirmed,
    doneNoConfirmationNeededByKind: done,
    cancelledByKind: cancelled,
    cancelledByReason: cancelledWhy,
    checkoutIncidents: incidents.length,
    checkoutIncidentReviews: reviews,
    checkoutIncidentFindings: reviewFindings,
    staffedLanes: lane(front, staffedLaneCount(day, t)),
    selfCheckout: lane(sco, selfCheckoutCount(day, t)),
    feeds: feedsAt(day.feedStatuses, msAt(day, t)).map((r) => ({ feed: r.data.provenance.system, state: r.data.state, window: intervalOf(day, r), zonesCovered: r.data.coverage?.zones?.length, completeness: r.data.coverage?.completeness, outages: r.data.outages?.length || undefined, record: r.id })),
    note: "feeds is each feed's latest FeedStatus: whether it covered what it should, so a part of the store with no reads can be told from one a feed didn't reach. Shelf counts are from each facing's latest shelf read at this time. A task marked done is confirmed only when a later record shows the fix; some kinds, such as exception reviews, need no confirmation. cancelledByReason gives the reason each cancelled task's record names. checkoutIncidentFindings are the reviewers' findings.",
  };
}

const intervalOf = (day: IndexedDay, r: { data: { window: { start: string; end: string } } }) => `${clock(secondsOf(day, r.data.window.start))} to ${clock(secondsOf(day, r.data.window.end))}`;
const staffedLaneCount = (day: IndexedDay, t: number) => profileOfDay(day, t)?.checkout?.staffedLanes ?? day.layout.fixtures.filter((f) => f.kind === "checkout_lane").length;
const selfCheckoutCount = (day: IndexedDay, t: number) => profileOfDay(day, t)?.checkout?.selfCheckoutStations ?? day.layout.fixtures.filter((f) => /^sco-/.test(f.id)).length;

function shelfGaps(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const want = str(args.status) || "out_of_stock";
  const dept = str(args.department).toLowerCase().replaceAll(" ", "_").replace("&", "and");
  const n = int(args.limit, 10);
  const traffic = trafficByZone(day, t);
  const rows: { v: FacingView; obs: OissRecord<ShelfObservationData>; at: number; from: number; gap: number; score: number }[] = [];
  for (const v of day.facings) {
    const i = lastAtOrBefore(v.statusTimes, t);
    const obs = i < 0 ? undefined : v.statusObs[i];
    const st = obs?.data.status;
    if (!obs || !st) continue;
    if (!(want === "both" ? st === "out_of_stock" || st === "low_stock" : st === want)) continue;
    const it = itemAt(day, v.facing.gtin, t);
    if (dept && it?.department !== dept && !it?.department.includes(dept) && !zoneName(day, v.zone).toLowerCase().includes(dept.replaceAll("_", " "))) continue;
    const from = since(v, t) ?? t;
    const gap = notInStockSince(v, t) ?? from;
    // Likely lost sales: a promoted item first, out of stock ahead of low stock, then how busy its zone is, then how long it has been short.
    const score = (priceOf(day, v.facing.gtin, t).promo ? 1e6 : 0) + (st === "out_of_stock" ? 5e5 : 0) + (traffic.get(v.zone) ?? 0) * 100 + (t - gap) / 60;
    rows.push({ v, obs, at: v.statusTimes[i]!, from, gap, score });
  }
  rows.sort((a, b) => b.score - a.score);
  const counts: Record<ReplenishBucket, number> = { noTask: 0, taskOpen: 0, doneNotConfirmed: 0, cancelled: 0 };
  const cancelledWhy = new Map<string, number>();
  const facings = rows.map(({ v, obs, at, from, gap }) => {
    const status = STATUS_LABEL[obs.data.status!];
    const rep = replenishment(day, v, t, gap, at, status);
    counts[rep.bucket]++;
    if (rep.bucket === "cancelled") {
      const why = rep.task?.outcome ?? "Reason not given";
      cancelledWhy.set(why, (cancelledWhy.get(why) ?? 0) + 1);
    }
    return {
      ...itemOf(day, v, t),
      ...where(day, v),
      status,
      since: clock(from),
      notInStockSince: clock(gap),
      lastShelfRead: clock(at),
      reportedBy: observer(obs),
      record: obs.id,
      zoneTrafficLast15Min: traffic.get(v.zone),
      replenishment: rep.status,
      replenishmentTask: taskRef(rep.task),
      routedTo: rep.task ? undefined : routedTo(day, t, "replenish", itemAt(day, v.facing.gtin, t)?.department),
      stock: stockOf(day, v.facing.gtin, t),
    };
  });
  const what = want === "both" ? "out of stock or low" : STATUS_LABEL[want as "out_of_stock"].toLowerCase();
  const answer = [
    `${plural(rows.length, "facing is", "facings are")} ${what}${dept ? ` in ${dept.replaceAll("_", " ")}` : ""}.`,
    counts.noTask && `${counts.noTask} with no replenishment task since it was last in stock.`,
    counts.taskOpen && `${counts.taskOpen} with a replenishment task open.`,
    counts.doneNotConfirmed && `${counts.doneNotConfirmed} with replenishment marked done but not confirmed by a shelf read.`,
    counts.cancelled && `${counts.cancelled} whose replenishment task was cancelled${cancelledWhy.size ? ` (${[...cancelledWhy].map(([k, n]) => `${n} ${k.toLowerCase()}`).join(", ")})` : ""}.`,
  ].filter(Boolean).join(" ");
  return {
    answer,
    asked: { status: want, department: dept || undefined },
    total: rows.length,
    shown: Math.min(n, rows.length),
    notShown: Math.max(0, rows.length - n),
    replenishment: counts,
    facings: facings.slice(0, n),
    note: "since: when the facing's current status began. notInStockSince: when it was last in stock. replenishment counts cover every facing listed in total, not only the rows shown. replenishmentTask.assignedTo is the team that has the task; routedTo, on a row with no task, is the team the store's task system routes replenishment to for that department. " + STOCK_NOTE,
  };
}

function lastFrom(v: FacingView, t: number, test: (r: OissRecord<ShelfObservationData>) => boolean) {
  for (let i = lastAtOrBefore(v.times, t); i >= 0; i--) if (test(v.obs[i]!)) return { r: v.obs[i]!, at: v.times[i]! };
  return undefined;
}

function report(day: IndexedDay, hit: { r: OissRecord<ShelfObservationData>; at: number } | undefined) {
  if (!hit) return undefined;
  const d = hit.r.data;
  return {
    record: hit.r.id,
    at: clock(hit.at),
    status: d.status && STATUS_LABEL[d.status],
    fillLevel: d.fillLevel,
    onFacing: d.observedGtin && d.observedGtin !== d.planogramGtin ? itemAt(day, d.observedGtin, hit.at)?.name ?? d.observedGtin : undefined,
    tagPrice: d.tagPrice && money(d.tagPrice),
    priceFile: d.systemPrice && money(d.systemPrice),
    flags: d.flags?.length ? d.flags : undefined,
  };
}

function statusNow(day: IndexedDay, v: FacingView, t: number) {
  const i = lastAtOrBefore(v.statusTimes, t);
  if (i < 0) return { status: STATUS_LABEL.none };
  const obs = v.statusObs[i]!;
  return { status: STATUS_LABEL[obs.data.status!], at: clock(v.statusTimes[i]!), reportedBy: observer(obs), record: obs.id };
}

function findItem(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const q = str(args.query).toLowerCase();
  if (!q) return { error: "Give part of an item name, a GTIN or a facing id." };
  const n = int(args.limit, 5, 10);
  const words = q.split(/\s+/).filter(Boolean);
  const matches = day.facings.filter((v) => {
    const name = (itemAt(day, v.facing.gtin, t)?.name ?? "").toLowerCase();
    return v.facing.id.toLowerCase() === q || v.facing.gtin === q || words.every((w) => name.includes(w));
  });
  return {
    query: q,
    total: matches.length,
    facings: matches.slice(0, n).map((v) => ({
      ...itemOf(day, v, t),
      ...where(day, v),
      shelfStatusNow: statusNow(day, v, t),
      shelfTag: tagStatus(day, v, t)?.row ?? "No price problem in the latest reads.",
      robot: report(day, lastFrom(v, t, isRobot)),
      shelfCamera: report(day, lastFrom(v, t, isCamera)),
      shelfLabels: report(day, lastFrom(v, t, isLabel)),
      tasks: (day.tasksByFacing.get(v.facing.id) ?? []).map((view) => taskLine(day, view, t)).filter(Boolean),
      stock: stockOf(day, v.facing.gtin, t),
    })),
    note: STOCK_NOTE,
  };
}

function storeTasks(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const state = str(args.state) || "open";
  const kind = str(args.kind);
  const n = int(args.limit, 10);
  const list = tasksAt(day, t).filter(({ latest }) => (state === "all" || (state === "open") === OPEN_STATES.has(latest.data.state)) && (!kind || latest.data.kind === kind));
  const byState: Record<string, number> = {};
  for (const { latest } of list) byState[TASK_STATE[latest.data.state]] = (byState[TASK_STATE[latest.data.state]] ?? 0) + 1;
  return {
    asked: { state, kind: kind || undefined },
    total: list.length,
    byState,
    tasks: list.slice(0, n).map(({ view, latest }) => ({ ...taskLine(day, view, t)!, location: taskWhere(day, latest), basedOn: latest.data.basedOn })),
    note: "Done means an associate marked the task done. Verified means a later record confirmed the fix; confirmedBy names it. outcome is how the task ended: the reason a cancelled task was cancelled, or a review's finding. assignedTo is the team that has the task; an unassigned task gives routedTo, the team the store routes that kind of task to. approvedBy, on a task an agent proposed, is who approved it before it was raised.",
  };
}

function taskWhere(day: IndexedDay, r: OissRecord<TaskData>): string {
  const l = r.data.location;
  if (l.facing) return `${zoneName(day, l.zone)}, ${l.facing}`;
  if (l.fixture) return checkoutName(l.fixture);
  return zoneName(day, l.zone);
}

type TagBucket = "wrongOnShelf" | "fixedWaitingForRead" | "flaggedAgainAfterFix";

/** Where a facing's shelf tag stands, when its latest robot tag read or its shelf label's latest report flags a price mismatch. */
function tagStatus(day: IndexedDay, v: FacingView, t: number): { bucket: TagBucket; row: ToolResult } | undefined {
  const robot = lastFrom(v, t, (r) => isRobot(r) && !!r.data.tagPrice);
  const label = lastFrom(v, t, isLabel);
  const robotWrong = !!robot?.r.data.flags?.includes("price_mismatch");
  const labelWrong = !!label?.r.data.flags?.includes("price_mismatch");
  if (!robotWrong && !labelWrong) return undefined;
  const flaggedAt = Math.max(robotWrong ? robot!.at : -1, labelWrong ? label!.at : -1);
  const view = latestTask(day, v.facing.id, "fix_shelf_tag", -Infinity, t);
  const r = view && taskAt(view, t);
  const at = view && changedAt(view, t);
  let bucket: TagBucket = "wrongOnShelf";
  let status: string;
  if (r && at !== undefined && DONE_STATES.has(r.data.state) && at >= flaggedAt) {
    bucket = "fixedWaitingForRead";
    status = `Fix marked done at ${clock(at)}. Not yet confirmed: the robot hasn't read this tag since.`;
  } else if (r && at !== undefined && DONE_STATES.has(r.data.state)) {
    bucket = "flaggedAgainAfterFix";
    status = `Flagged again at ${clock(flaggedAt)}, after a fix marked done at ${clock(at)}.`;
  } else if (r && OPEN_STATES.has(r.data.state)) status = `Wrong on the shelf. Fix task ${TASK_STATE[r.data.state].toLowerCase()}.`;
  else if (r && at !== undefined) status = `Wrong on the shelf. Fix task cancelled at ${clock(at)}. ${cancelReason(r.data)}`;
  else status = "Wrong on the shelf. No fix task yet.";
  const register = priceOf(day, v.facing.gtin, t).price;
  const tag = robotWrong ? robot!.r.data.tagPrice : label?.r.data.tagPrice;
  const robotTag = robot?.r.data.tagPrice?.amount;
  const labelShows = label?.r.data.tagPrice?.amount;
  return {
    bucket,
    row: {
      ...itemOf(day, v, t),
      ...where(day, v),
      status,
      flaggedBy: robotWrong && labelWrong ? "robot and shelf labels" : robotWrong ? "robot" : "shelf labels",
      flaggedAt: clock(flaggedAt),
      shelfTagVsRegister: tag && register ? (tag.amount < register.amount ? "tag lower than the register price" : "tag higher than the register price") : undefined,
      robotTagRead: robot && { record: robot.r.id, at: clock(robot.at), tagPrice: money(robot.r.data.tagPrice), flagged: robotWrong },
      shelfLabel: label && { record: label.r.id, at: clock(label.at), shows: money(label.r.data.tagPrice), flagged: labelWrong },
      robotAndLabelsDisagree: robotTag !== undefined && labelShows !== undefined && robotTag !== labelShows,
      fixTask: taskRef(view && taskLine(day, view, t)),
      routedTo: view ? undefined : routedTo(day, t, "fix_shelf_tag"),
    },
  };
}

function shelfTagIssues(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const n = int(args.limit, 10);
  const counts: Record<TagBucket, number> = { wrongOnShelf: 0, fixedWaitingForRead: 0, flaggedAgainAfterFix: 0 };
  const rows: { bucket: TagBucket; row: ToolResult }[] = [];
  for (const v of day.facings) {
    const s = tagStatus(day, v, t);
    if (!s) continue;
    counts[s.bucket]++;
    rows.push(s);
  }
  const order: Record<TagBucket, number> = { wrongOnShelf: 0, flaggedAgainAfterFix: 1, fixedWaitingForRead: 2 };
  rows.sort((a, b) => order[a.bucket] - order[b.bucket]);
  const confirmedToday = tasksAt(day, t).filter(({ latest }) => latest.data.kind === "fix_shelf_tag" && latest.data.state === "verified").length;
  const parts = [`${plural(counts.wrongOnShelf, "shelf tag is", "shelf tags are")} wrong on the shelf now.`];
  if (counts.flaggedAgainAfterFix) parts.push(`${plural(counts.flaggedAgainAfterFix, "tag was", "tags were")} flagged again after a fix.`);
  if (counts.fixedWaitingForRead) parts.push(`${plural(counts.fixedWaitingForRead, "fix is", "fixes are")} marked done and waiting for the robot's next read to confirm.`);
  return {
    answer: parts.join(" "),
    counts: { ...counts, fixesConfirmedToday: confirmedToday },
    tags: rows.slice(0, n).map((r) => r.row),
    note: "wrongOnShelf: the latest read shows a price other than the register price and no fix has been marked done since. fixedWaitingForRead: an associate marked the fix done after the read that flagged it, and no read has confirmed it yet. fixesConfirmedToday: fixes a later robot read confirmed. A tag with no fix task gives routedTo, the team the store routes shelf tag fixes to. The records don't say why a tag was wrong.",
  };
}

function frontEndStatus(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const hours = typeof args.hours === "number" && args.hours > 0 ? Math.min(args.hours, 16) : 2;
  const series = (zone: string) => {
    const s = day.zoneSeries.get(zone);
    if (!s) return [];
    const out: ToolResult[] = [];
    for (let i = lastAtOrBefore(s.end, t); i >= 0 && s.end[i]! > t - hours * 3600; i--) {
      const r = s.recs[i]!;
      out.push({ id: r.id, interval: intervalOf(day, r), inLine: r.data.metrics.queueLength, avgWaitSeconds: r.data.metrics.avgWaitSeconds, openLanes: r.data.metrics.openLanes });
    }
    return out;
  };
  const staffed = staffedLaneCount(day, t);
  const latest = zoneMetricAt(day, FRONT(day), t);
  const laneTasks = tasksAt(day, t)
    .filter(({ latest }) => latest.data.kind === "open_lane")
    .slice(0, 5)
    .map(({ view, latest }) => {
      const at = clock(changedAt(view, t));
      const st = latest.data.state;
      const status = OPEN_STATES.has(st) ? `${TASK_STATE[st]}: no lane opened yet.` : st === "verified" ? `Done, confirmed at ${at} by a front-end reading with another lane open.` : st === "done" ? `Marked done at ${at}; not yet confirmed by a front-end reading.` : `Cancelled at ${at}. ${cancelReason(latest.data)}`;
      return { ...taskLine(day, view, t)!, status };
    });
  const m = latest?.data.metrics;
  const openTask = tasksAt(day, t).find(({ latest }) => latest.data.kind === "open_lane" && OPEN_STATES.has(latest.data.state));
  const openLaneNow = openTask && stateWithTeam(openTask.latest.data.state, assigneeName(openTask.latest.data.assignedTo));
  // Another store's records may leave out a metric, and its layout may list no staffed lanes: say only what they give.
  const canJudge = m?.avgWaitSeconds !== undefined && staffed > 0;
  const threshold = openLaneSeconds(day, t);
  const meets = canJudge && threshold !== undefined && m!.avgWaitSeconds! >= threshold && (m?.openLanes ?? staffed) < staffed;
  const reading = m && [m.openLanes !== undefined ? (staffed > 0 ? `${m.openLanes} of ${staffed} staffed lanes open` : `${m.openLanes} lanes open`) : undefined, m.queueLength !== undefined ? `${m.queueLength} in line` : undefined, m.avgWaitSeconds !== undefined ? `${m.avgWaitSeconds} s average wait` : undefined].filter(Boolean).join(", ");
  const verdict = !canJudge || threshold === undefined
    ? `The records don't give ${m?.avgWaitSeconds === undefined ? "the average wait" : staffed > 0 ? "the store's rule for opening another staffed lane" : "how many staffed lanes the store has"}, so the rule can't be checked.`
    : meets
      ? `That meets the store's rule for opening another staffed lane. ${openLaneNow ? `An open-lane task is ${openLaneNow.toLowerCase()}.` : "No open-lane task is open yet."}`
      : m?.openLanes === staffed
        ? "Every staffed lane is open."
        : "That is under the store's rule for opening another staffed lane.";
  return {
    answer: latest ? `${reading ? `${reading} ` : ""}(${intervalOf(day, latest)}). ${verdict}`.replace(/^\(/, "Front-end reading (") : "No front-end reading yet today.",
    hours,
    staffedLanesInStore: staffed,
    selfCheckoutStations: selfCheckoutCount(day, t),
    now: latest && { record: latest.id, interval: intervalOf(day, latest), inLine: m?.queueLength, avgWaitSeconds: m?.avgWaitSeconds, openLanes: m?.openLanes, of: staffed, meetsOpenLaneRule: meets },
    openLaneRule: ruleOf(profileOfDay(day, t), "open-lane")?.description ?? "The records don't give the store's rule for opening another staffed lane: it has no StoreProfile with one.",
    staffedLanes: series(FRONT(day)),
    selfCheckout: series(SCO(day)),
    openLaneTasks: laneTasks,
    routedTo: meets && !openTask ? routedTo(day, t, "open_lane") : undefined,
  };
}

function zoneTraffic(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const n = int(args.limit, 10);
  const rows = [...day.zones.values()]
    .map((z) => ({ z, r: zoneMetricAt(day, z.id, t) }))
    .filter(({ r }) => r && r.data.metrics.traffic !== undefined)
    .sort((a, b) => (b.r!.data.metrics.traffic ?? 0) - (a.r!.data.metrics.traffic ?? 0));
  return {
    note: "entered: shoppers who entered the zone during the interval. avgOccupancy: shoppers in the zone on average.",
    zones: rows.slice(0, n).map(({ z, r }) => ({ zone: z.name, id: r!.id, interval: intervalOf(day, r!), entered: r!.data.metrics.traffic, avgOccupancy: r!.data.metrics.avgOccupancy, avgDwellSeconds: r!.data.metrics.avgDwellSeconds })),
  };
}

type ReviewBucket = "notReviewed" | "reviewed" | "reviewCancelled";

/** Where the store's review of a checkout exception stands, from its review task. The vendor's incident record keeps the vendor's own status. */
function reviewOf(day: IndexedDay, inc: OissRecord<IncidentData>, t: number): { bucket: ReviewBucket; status: string; finding?: string; task?: ReturnType<typeof taskLine> } {
  const view = day.tasks.find((v) => v.versions[0]!.data.kind === "review_exception" && v.versions[0]!.data.basedOn?.includes(inc.id));
  const r = view && taskAt(view, t);
  if (!view || !r) return { bucket: "notReviewed", status: `Not reviewed yet. No review task yet; the store routes exception reviews to the ${routedTo(day, t, "review_exception")}.` };
  const task = taskLine(day, view, t);
  const at = clock(changedAt(view, t));
  if (OPEN_STATES.has(r.data.state)) return { bucket: "notReviewed", status: `Not reviewed yet. Review task ${stateWithTeam(r.data.state, task?.assignedTo)}.`, task };
  if (r.data.state === "cancelled") return { bucket: "reviewCancelled", status: `Review task cancelled at ${at}. ${cancelReason(r.data)}`, task };
  const finding = outcomeText(r.data);
  return { bucket: "reviewed", finding: task?.outcome, status: finding ? `Reviewed at ${at}. Finding: ${finding}` : `Reviewed: the review task was marked done at ${at}. The records don't say what the reviewer found.`, task };
}

function checkoutIncidents(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const sev = str(args.severity);
  const n = int(args.limit, 10);
  const list = incidentsUpTo(day.incidents, t)
    .filter((r) => !sev || r.data.severity === sev)
    .map((r) => ({ r, review: reviewOf(day, r, t) }))
    .reverse();
  const reviews: Record<ReviewBucket, number> = { notReviewed: 0, reviewed: 0, reviewCancelled: 0 };
  const findings: Record<string, number> = {};
  const byType: Record<string, number> = {};
  for (const { r, review } of list) {
    reviews[review.bucket]++;
    if (review.finding) findings[review.finding] = (findings[review.finding] ?? 0) + 1;
    const type = INCIDENT_LABEL[r.data.incidentType] ?? r.data.incidentType;
    byType[type] = (byType[type] ?? 0) + 1;
  }
  // Those still waiting for a person come first.
  list.sort((a, b) => (a.review.bucket === "notReviewed" ? 0 : 1) - (b.review.bucket === "notReviewed" ? 0 : 1));
  return {
    answer: `${plural(list.length, "checkout exception", "checkout exceptions")} so far: ${reviews.notReviewed} not reviewed yet, ${reviews.reviewed} reviewed${Object.keys(findings).length ? ` (${Object.entries(findings).map(([k, n]) => `${n} ${k.toLowerCase()}`).join(", ")})` : ""}${reviews.reviewCancelled ? `, ${reviews.reviewCancelled} with the review cancelled` : ""}.`,
    total: list.length,
    reviews,
    reviewFindings: findings,
    byType,
    incidents: list.slice(0, n).map(({ r, review }) => ({
      id: r.id,
      at: clock(secondsOf(day, r.time)),
      type: INCIDENT_LABEL[r.data.incidentType] ?? r.data.incidentType,
      severity: r.data.severity,
      checkout: checkoutName(r.data.location.fixture),
      review: review.status,
      vendorStatus: INCIDENT_STATUS[r.data.status] ?? r.data.status,
      items: r.data.gtins?.map((g) => itemAt(day, g, t)?.name ?? g),
      vendorSummary: r.data.summary,
      confidence: r.data.confidence,
      evidence: r.data.evidence?.map((id) => ({ id, retainUntil: day.evidence.get(id)?.data.retainUntil?.slice(0, 10) })),
      reviewTask: taskRef(review.task),
    })),
    note: "review is where the store's own review stands, and the reviewer's finding, from its review task. vendorStatus is the vendor's status on its incident record, which the store's review doesn't update. Every incident is a possible exception for a person to review; only the reviewer's finding says what happened.",
  };
}

/** Who raises a task the Store Operations Assistant proposed and the store manager approved. */
export const ASSISTANT_CREATOR = "agent:store-operations-assistant";
/** The store manager who approves proposed tasks on the page (OISS Task approval). */
export { STORE_MANAGER } from "../describe.ts";

export type ProposalKind = "replenish" | "go_back" | "fix_shelf_tag";

/** The kinds of task each agent may propose. Loss prevention and the front end propose none. */
export const PROPOSAL_KINDS: Partial<Record<AgentId, ProposalKind[]>> = { availability: ["replenish", "go_back"], price_and_label: ["fix_shelf_tag"] };

export interface Proposal {
  /** One of the demo's kinds for its agents; any kind the spec lists for the Explorer's records agent. */
  kind: TaskKind;
  facing: string;
  /** Where the task is, for a proposal that isn't for one facing (the records agent's may be for a fixture or zone). */
  location?: TaskData["location"];
  title: string;
  /** Team id, such as team:dairy, and its name. */
  assignedTo: string;
  team: string;
  /** The record that shows the facing needs the work. */
  basedOn: string;
  reason?: string;
}

export type Decision = { decision: "proposed"; proposal: Proposal } | { decision: "rejected"; reason: string; openTask?: string };

/**
 * Decides, in code and from the records alone, whether a task may go to the store manager: the facing
 * exists, the latest records show the work is needed, and no task for it is open or was just cancelled for
 * want of backroom stock. The model only asks; this decides. The page runs it again at approval, so a
 * task is never raised on records that have changed since it was proposed.
 */
export function decideTask(day: IndexedDay, t: number, kind: string, facing: string, allowed: readonly string[] = ["replenish", "go_back", "fix_shelf_tag"]): Decision {
  if (!allowed.includes(kind)) return { decision: "rejected", reason: `This agent can propose only ${allowed.map((k) => TASK_KIND[k as ProposalKind].toLowerCase()).join(" or ")} tasks.` };
  if (t < day.open || t >= day.close) return { decision: "rejected", reason: "The store is closed, so no shelf task can be raised now." };
  const v = day.facings.find((f) => f.facing.id === facing);
  if (!v) return { decision: "rejected", reason: `There is no facing ${facing || "with that id"}. Use a facing id from a tool result.` };
  const name = itemAt(day, v.facing.gtin, t)?.name ?? facing;
  const open = (day.tasksByFacing.get(facing) ?? []).map((view) => ({ view, r: taskAt(view, t) })).find(({ r }) => r && r.data.kind === kind && OPEN_STATES.has(r.data.state));
  if (open) return { decision: "rejected", reason: `A ${TASK_KIND[kind as ProposalKind].toLowerCase()} task for ${name} is already ${TASK_STATE[open.r!.data.state].toLowerCase()}.`, openTask: open.r!.id };
  const obs = latestObservation(v, t);
  const latest = lastFrom(v, t, () => true);
  let basedOn: string | undefined;
  let title: string;
  if (kind === "replenish") {
    title = `Replenish ${name}`;
    const status = obs?.data.status;
    if (status !== "out_of_stock" && status !== "low_stock") return { decision: "rejected", reason: `The latest shelf read shows ${name} ${STATUS_LABEL[status ?? "none"].toLowerCase()}, so it needs no replenishment.` };
    const cancelled = latestTask(day, facing, "replenish", -Infinity, t);
    const last = cancelled && taskAt(cancelled, t);
    if (last?.data.state === "cancelled" && last.data.resolution?.outcome === "no_backroom_stock") return { decision: "rejected", reason: `The last replenishment task for ${name} was cancelled for no backroom stock. It needs a store order, not another task.` };
    basedOn = obs!.id;
  } else if (kind === "go_back") {
    title = `Clear a go-back from the ${name} facing`;
    if (!latest?.r.data.flags?.includes("misplaced_item")) return { decision: "rejected", reason: `The latest read of the ${name} facing shows no misplaced item.` };
    basedOn = latest.r.id;
  } else {
    title = `Fix the shelf tag for ${name}`;
    const tag = tagStatus(day, v, t);
    if (!tag || tag.bucket === "fixedWaitingForRead") return { decision: "rejected", reason: tag ? `The fix for ${name}'s shelf tag is marked done and waits for the robot's next read.` : `The latest reads show no price problem on ${name}'s shelf tag.` };
    const robot = tag.row.robotTagRead as { record: string; flagged: boolean } | undefined;
    const label = tag.row.shelfLabel as { record: string } | undefined;
    basedOn = (robot?.flagged ? robot.record : label?.record) ?? latest!.r.id;
  }
  const team = routeId(day, t, kind as ProposalKind, itemAt(day, v.facing.gtin, t)?.department);
  return { decision: "proposed", proposal: { kind: kind as ProposalKind, facing, title, assignedTo: team?.id ?? "", team: team?.name ?? "", basedOn } };
}

function proposeTask(day: IndexedDay, t: number, agent: AgentId, args: ToolArgs): ToolResult {
  const d = decideTask(day, t, str(args.kind), str(args.facing), PROPOSAL_KINDS[agent] ?? []);
  if (d.decision === "rejected") return { ...d, answer: `Not proposed: ${d.reason}` };
  const reason = str(args.reason).slice(0, 200) || undefined;
  return { decision: "proposed", proposal: { ...d.proposal, reason }, answer: `Proposed "${d.proposal.title}" for ${d.proposal.team}. It waits for the store manager to approve it on this page; nothing is raised until then.` };
}

export function getRecord(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const id = str(args.id);
  const r = day.byId.get(id) as AnyRecord | undefined;
  if (!r || secondsOf(day, r.time) > t) return { error: `No record ${id} has arrived by ${clock(t)}.` };
  if (r.type === "oiss.StoreLayout") return { id: r.id, type: r.type, note: "The store layout and planogram. Use the other tools for its facings." };
  // A privacy class or record type the demo doesn't know counts as restricted (spec/versioning.md).
  const privacy = effectivePrivacy(r);
  if (privacy === "restricted" && r.type !== "oiss.Incident") return { id: r.id, type: r.type, time: r.time, source: r.source, privacy, note: "Restricted: only named roles may open this record's media." };
  if (r.type === "oiss.ShopperPath") return { id: r.id, type: r.type, time: r.time, privacy, note: "An anonymous shopper path; its points are left out." };
  const { provenance, ...data } = r.data as unknown as { provenance: unknown } & Record<string, unknown>;
  return { id: r.id, type: r.type, time: r.time, source: r.source, subject: r.subject, oissversion: r.oissversion, privacy, provenance, data };
}

// ---- store insights ---------------------------------------------------------------

const DISAGREEMENT_KINDS = ["availability", "misplaced_item", "price"] as const;
const DISAGREEMENT_LABEL: Record<Disagreement["kind"], string> = { availability: "availability", misplaced_item: "misplaced item", price: "shelf tag price" };

/** What each of two sources said about a facing, in a store team's words. */
function saidBy(d: Disagreement, r: OissRecord<ShelfObservationData>): string {
  if (d.kind === "price") return r.data.tagPrice ? `tag reads ${money(r.data.tagPrice)}` : "no tag price";
  if (d.kind === "misplaced_item") return r.data.flags?.includes("misplaced_item") ? "misplaced item on the facing" : "no misplaced item";
  return r.data.status ? STATUS_LABEL[r.data.status].toLowerCase() : "no status";
}

/** Which kind of source the other side of a disagreement is, as a vendor category. */
const sourceKind = (r: OissRecord<ShelfObservationData>) => (isCamera(r) ? "shelf cameras" : isLabel(r) ? "electronic shelf labels" : observer(r));

function vendorDisagreements(day: IndexedDay, t: number, args: ToolArgs): ToolResult {
  const n = int(args.limit, 10);
  const kind = (DISAGREEMENT_KINDS as readonly string[]).includes(str(args.kind)) ? (str(args.kind) as Disagreement["kind"]) : undefined;
  const groups = groupDisagreements(disagreementsUpTo(day, t)).filter((g) => !kind || g.latest.kind === kind);
  const counts = { standing: 0, settled: 0 };
  const byKind: Record<string, number> = {};
  const byPair: Record<string, number> = {};
  const rows = groups.map((g) => {
    const d = g.latest;
    const v = day.facings[d.facing]!;
    // A disagreement stands until the robot passes the facing again and no longer disagrees about it.
    const lastRobot = lastFrom(v, t, isRobot);
    const standing = !lastRobot || lastRobot.r.id === d.robot.id;
    counts[standing ? "standing" : "settled"]++;
    byKind[DISAGREEMENT_LABEL[d.kind]] = (byKind[DISAGREEMENT_LABEL[d.kind]] ?? 0) + 1;
    const pair = `shelf-scanning robot vs ${sourceKind(d.other)}`;
    byPair[pair] = (byPair[pair] ?? 0) + 1;
    const item = itemOf(day, v, t);
    // The register price when the robot read the tag, which a promotion may have changed since.
    const register = priceOf(day, v.facing.gtin, secondsOf(day, d.robot.time)).price?.amount;
    const matches = (r: OissRecord<ShelfObservationData>) => r.data.tagPrice?.amount === register;
    return {
      standing,
      row: {
        about: DISAGREEMENT_LABEL[d.kind],
        ...item,
        ...where(day, v),
        robot: { says: saidBy(d, d.robot), at: clock(secondsOf(day, d.robot.time)), id: d.robot.id },
        other: { source: sourceKind(d.other), says: saidBy(d, d.other), at: clock(secondsOf(day, d.other.time)), id: d.other.id },
        matchesRegisterPrice: d.kind === "price" ? (matches(d.robot) ? "the robot's read" : matches(d.other) ? `the ${sourceKind(d.other)}` : "neither") : undefined,
        readToCheck: d.kind === "price" ? (matches(d.robot) ? `the ${sourceKind(d.other)}'s, which doesn't match the register price` : matches(d.other) ? "the robot's, which doesn't match the register price" : "both, since neither matches the register price") : undefined,
        secondLook: (() => {
          const look = d.kind === "availability" ? secondLookAt(day, d.facing, g.first, t) : undefined;
          if (!look) return undefined;
          const saw = look.data.finding?.status;
          const says = saw ? STATUS_LABEL[saw].toLowerCase() : "no status";
          const agreesWith = saw === d.robot.data.status ? "the shelf-scanning robot" : saw === d.other.data.status ? `the ${sourceKind(d.other)}` : "neither";
          return { says, at: clock(secondsOf(day, look.time)), id: look.id, model: look.data.provenance.model?.name, confidence: look.data.confidence, reason: secondLookReason(look), agreesWith, frame: look.data.evidence?.[0], crossCheck: (() => {
            const c = crossCheckOf(look);
            return c && { verdict: c.verdict, checks: c.checks.map((x) => ({ against: x.from, says: x.says, at: clock(secondsOf(day, x.at)), id: x.record, fits: x.agrees })) };
          })() };
        })(),
        since: clock(g.first),
        robotPasses: g.passes,
        status: standing ? "Still disagreeing: the robot hasn't passed the facing again since." : `Settled: the robot's later pass at ${clock(lastRobot!.at)} no longer disagrees.`,
        settledBy: standing ? undefined : lastRobot!.r.id,
        routedTo: routedTo(day, t, d.kind === "price" ? "fix_shelf_tag" : d.kind === "misplaced_item" ? "go_back" : "replenish", item.department),
      },
    };
  });
  rows.sort((a, b) => Number(b.standing) - Number(a.standing));
  const what = kind ? `${DISAGREEMENT_LABEL[kind]} disagreements` : "vendor disagreements";
  return {
    answer: groups.length ? `${plural(counts.standing, "facing still has", "facings still have")} ${kind ? `a ${DISAGREEMENT_LABEL[kind]} disagreement` : "a disagreement between two sources"}; ${counts.settled} more settled on the robot's next pass.` : `No ${what} so far today.`,
    counts: { ...counts, byKind, bySources: byPair },
    disagreements: rows.slice(0, n).map((r) => r.row),
    note: "Each pass of the shelf-scanning robot is checked against the latest report from the shelf cameras and the electronic shelf labels for the same facing; every vendor reports the same facing ids, so the check is a simple comparison. The records don't say which source is right or why two sources disagree, except for a shelf tag price, where matchesRegisterPrice says whose read matches the item master and readToCheck names the read to check. Don't guess beyond that: never say what is likely wrong or what likely needs fixing. Someone should look at a facing that is still disagreeing; routedTo is the team the store routes that kind of shelf work to. A row with secondLook had a third source look again: a vision model read a fresh shelf-camera frame of the facing, and its record is an Annotation on the two reads, so it doesn't change either. Say what it found, when, which source it agrees with and the model, and cite its record id; it is one more read, not proof, so a person should still confirm before acting. Its crossCheck says how the answer fits the facing's other records, none of them images: the latest restocking task and the latest shelf read since the disagreement. Say whether it fits them, and when the verdict is conflicts, name the record that doesn't fit and cite its id.",
  };
}

/** One store's operating figures at time t, for comparing stores. */
export interface StoreCard {
  storeNumber: string;
  name: string;
  /** Share of facings read so far whose latest read isn't out of stock, in percent. */
  onShelfAvailabilityPct: number;
  outOfStock: number;
  lowStock: number;
  openReplenishmentTasks: number;
  replenishmentsCancelledNoBackroomStock: number;
  shelfTasksConfirmed: number;
  shelfTagsWrongOnShelf: number;
  /** Shoppers counted through the staffed lanes and self-checkout so far. */
  shoppersThroughCheckout: number;
  avgWaitSecondsSoFar: number;
  longestIntervalWaitSeconds: number;
  latestAvgWaitSeconds?: number;
  staffedLanesOpen?: number;
  staffedLanes: number;
  checkoutExceptions: number;
  checkoutExceptionsNotReviewed: number;
  vendorDisagreementsStanding: number;
  /** Record ids behind the figures, for the store whose records are on the page. */
  records?: Record<string, string>;
}

export function storeCard(day: IndexedDay, t: number): StoreCard {
  let outOfStock = 0;
  let lowStock = 0;
  let read = 0;
  for (const v of day.facings) {
    const st = latestObservation(v, t)?.data.status;
    if (!st || st === "unknown") continue;
    read++;
    if (st === "out_of_stock") outOfStock++;
    else if (st === "low_stock") lowStock++;
  }
  let openReplenishment = 0;
  let cancelledNoStock = 0;
  let confirmed = 0;
  for (const { latest } of tasksAt(day, t)) {
    const d = latest.data;
    if (d.kind === "replenish" && OPEN_STATES.has(d.state)) openReplenishment++;
    if (d.kind === "replenish" && d.state === "cancelled" && d.resolution?.outcome === "no_backroom_stock") cancelledNoStock++;
    if ((d.kind === "replenish" || d.kind === "go_back" || d.kind === "fix_shelf_tag") && d.state === "verified") confirmed++;
  }
  let tagsWrong = 0;
  for (const v of day.facings) if (tagStatus(day, v, t)?.bucket === "wrongOnShelf") tagsWrong++;
  const series = (zone: string) => {
    const s = day.zoneSeries.get(zone);
    return s ? s.recs.slice(0, lastAtOrBefore(s.end, t) + 1) : [];
  };
  const front = series(FRONT(day));
  const sco = series(SCO(day));
  const waits = front.map((r) => r.data.metrics.avgWaitSeconds ?? 0);
  const incidents = incidentsUpTo(day.incidents, t);
  const disagreements = groupDisagreements(disagreementsUpTo(day, t)).filter((g) => lastFrom(day.facings[g.latest.facing]!, t, (r) => isRobot(r))?.r.id === g.latest.robot.id).length;
  const latest = front.at(-1);
  return {
    storeNumber: day.layout.store.storeNumber,
    name: day.layout.store.name,
    onShelfAvailabilityPct: read ? Math.round((1000 * (read - outOfStock)) / read) / 10 : 100,
    outOfStock,
    lowStock,
    openReplenishmentTasks: openReplenishment,
    replenishmentsCancelledNoBackroomStock: cancelledNoStock,
    shelfTasksConfirmed: confirmed,
    shelfTagsWrongOnShelf: tagsWrong,
    shoppersThroughCheckout: [...front, ...sco].reduce((n, r) => n + (r.data.metrics.traffic ?? 0), 0),
    avgWaitSecondsSoFar: waits.length ? Math.round(waits.reduce((a, b) => a + b, 0) / waits.length) : 0,
    longestIntervalWaitSeconds: waits.length ? Math.max(...waits) : 0,
    latestAvgWaitSeconds: latest?.data.metrics.avgWaitSeconds,
    staffedLanesOpen: latest?.data.metrics.openLanes,
    staffedLanes: staffedLaneCount(day, t),
    checkoutExceptions: incidents.length,
    checkoutExceptionsNotReviewed: incidents.filter((r) => reviewOf(day, r, t).bucket === "notReviewed").length,
    vendorDisagreementsStanding: disagreements,
  };
}

/**
 * This store's replenishment tasks that match, by the team they sit with, most first: "Grocery team 3, Dairy
 * team 1". A task not yet assigned counts with the team the store would route it to. Empty when none match.
 */
function replenishmentTeams(day: IndexedDay, t: number, match: (d: TaskData) => boolean): string {
  const counts = new Map<string, number>();
  for (const { latest } of tasksAt(day, t)) {
    const d = latest.data;
    if (d.kind !== "replenish" || !match(d)) continue;
    const team = assigneeName(d.assignedTo) || routedTo(day, t, "replenish", departmentAt(day, d.location.facing, t)) || "a team the records don't name";
    counts.set(team, (counts.get(team) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([team, n]) => `${team} ${n}`)
    .join(", ");
}

/** Another store of the district: its figures every few minutes through its day, worked out where its records are. */
export interface PeerStore {
  id: string;
  storeNumber: string;
  name: string;
  /** Times of the cards, in seconds since store midnight, ascending. */
  times: number[];
  cards: StoreCard[];
}

/** Whether a higher figure is better, for the figures stores are ranked on. */
const RANKED: [keyof StoreCard, "higher" | "lower", string][] = [
  ["onShelfAvailabilityPct", "higher", "on-shelf availability"],
  ["outOfStock", "lower", "out-of-stock facings"],
  ["lowStock", "lower", "low-stock facings"],
  ["openReplenishmentTasks", "lower", "open replenishment tasks"],
  ["replenishmentsCancelledNoBackroomStock", "lower", "replenishments cancelled for no backroom stock"],
  ["shelfTasksConfirmed", "higher", "shelf tasks confirmed"],
  ["shelfTagsWrongOnShelf", "lower", "shelf tags wrong on the shelf"],
  ["shoppersThroughCheckout", "higher", "shoppers through checkout so far"],
  ["avgWaitSecondsSoFar", "lower", "average checkout wait so far"],
  ["checkoutExceptions", "lower", "checkout exceptions"],
  ["checkoutExceptionsNotReviewed", "lower", "checkout exceptions not yet reviewed"],
  ["vendorDisagreementsStanding", "lower", "facings where two vendors still disagree"],
];

/** The kind of task behind a store figure whose work goes to one team. Shelf figures span departments, so they name none. */
/** Shelf figures in the district comparison, whose work routes by each item's department. */
const SHELF_FIGURES = new Set<keyof StoreCard>(["onShelfAvailabilityPct", "outOfStock", "lowStock", "openReplenishmentTasks", "replenishmentsCancelledNoBackroomStock", "shelfTasksConfirmed"]);

const ROUTED: Partial<Record<keyof StoreCard, TaskData["kind"]>> = {
  shelfTagsWrongOnShelf: "fix_shelf_tag",
  avgWaitSecondsSoFar: "open_lane",
  checkoutExceptions: "review_exception",
  checkoutExceptionsNotReviewed: "review_exception",
};

function compareStores(day: IndexedDay, t: number, peers: PeerStore[] | undefined): ToolResult {
  if (!peers?.length) return { error: "The other stores' figures aren't available right now, so this store can't be compared with them." };
  const own = storeCard(day, t);
  const front = zoneMetricAt(day, FRONT(day), t);
  const sco = zoneMetricAt(day, SCO(day), t);
  const records: Record<string, string> = {};
  if (front) records.latestFrontEndMetric = front.id;
  if (sco) records.latestSelfCheckoutMetric = sco.id;
  const gaps = day.facings.map((v) => latestObservation(v, t)).filter((r) => r?.data.status === "out_of_stock");
  if (gaps[0]) records.sampleOutOfStockRead = gaps[0].id;
  const stores: (StoreCard & { thisStore?: true; asOf: string })[] = [{ ...own, thisStore: true, asOf: clock(t), records }];
  for (const p of peers) {
    const i = lastAtOrBefore(p.times, t);
    if (i >= 0) stores.push({ ...p.cards[i]!, asOf: clock(p.times[i]!) });
  }
  // Shelf work routes by each item's department, so a shelf figure lists every team it could go to, by name: a
  // phrase such as "the team for each item's department" comes back from the model as "department team",
  // which isn't a team.
  const teams = [...new Set([...day.items.values()].map((i) => routedTo(day, t, "replenish", i.department)))].sort();
  const shelfTeams = `${teams.slice(0, -1).join(", ")} or ${teams.at(-1)}, whichever handles the item`;
  // Which teams this store's own replenishment tasks sit with, so an answer can name them.
  const byTeam: Partial<Record<keyof StoreCard, string>> = {
    openReplenishmentTasks: replenishmentTeams(day, t, (d) => OPEN_STATES.has(d.state)),
    replenishmentsCancelledNoBackroomStock: replenishmentTeams(day, t, (d) => d.state === "cancelled" && d.resolution?.outcome === "no_backroom_stock"),
  };
  const ranks: Record<string, { thisStore: string; best?: string; worst?: string; allTied?: number; districtAverage: number; routedTo?: string; thisStoreByTeam?: string }> = {};
  for (const [key, better, label] of RANKED) {
    const value = (c: StoreCard) => c[key] as number;
    const beats = (x: number, y: number) => (better === "higher" ? x > y : x < y);
    const mine = value(stores[0]!);
    const place = 1 + stores.filter((c) => beats(value(c), mine)).length;
    const tied = stores.filter((c) => value(c) === mine).length > 1;
    const values = stores.map(value);
    const top = better === "higher" ? Math.max(...values) : Math.min(...values);
    const bottom = better === "higher" ? Math.min(...values) : Math.max(...values);
    const named = (v: number) => `${stores.filter((c) => value(c) === v).map((c) => c.name).join("; ")} (${v})`;
    const avg = values.reduce((a, b) => a + b, 0) / values.length;
    const team = ROUTED[key] ? routedTo(day, t, ROUTED[key]) : SHELF_FIGURES.has(key) ? shelfTeams : undefined;
    const mineByTeam = byTeam[key] || undefined;
    ranks[label] =
      top === bottom
        ? { thisStore: `tied with every store`, allTied: top, districtAverage: top, routedTo: team, thisStoreByTeam: mineByTeam }
        : { thisStore: `${place} of ${stores.length}${tied ? ", tied" : ""}`, best: named(top), worst: named(bottom), districtAverage: Math.round(avg * 10) / 10, routedTo: team, thisStoreByTeam: mineByTeam };
  }
  return {
    asOf: clock(t),
    stores,
    ranks,
    note: `This store is ${own.name}; the others are the district's stores, built to the same prototype floor plan and planogram, so each figure compares like for like. Every figure comes from each store's own OISS records at the same time of day (each store's asOf). Only this store's records are on this page: cite its ids from records, and name the store for any other store's figure instead of citing an id. onShelfAvailabilityPct is the share of facings read so far whose latest read isn't out of stock. shoppersThroughCheckout counts shoppers through the staffed lanes and self-checkout so far. avgWaitSecondsSoFar averages the staffed lanes' 15-minute average waits since opening. The records don't say why one store differs from another; say so, and name what the figures point to. A figure's routedTo is the team the store routes that kind of work to, and thisStoreByTeam says which teams this store's own tasks behind the figure sit with, by name and count; name a team only from those, by its name, such as Grocery team, and for a figure without either name none. Cite this store's figures with the ids in its records, such as latestFrontEndMetric for its checkout wait.`,
  };
}

/** What some tools need beyond the day: the other stores of the district, for compare_stores. */
export interface ToolContext {
  peers?: PeerStore[];
  /** The stock forecast at the question's time, run once by the page before the tool reads it. */
  forecast?: ForecastRun;
  /** The looks the page took for this call of look_at_shelf or look_at_evidence, before the tool reads them. */
  looks?: LookRun;
}

/** The facings look_at_shelf looks at: those named, or the top out-of-stock ones, each with its latest shelf read. */
export function shelfLookTargets(day: IndexedDay, t: number, args: ToolArgs): { targets: LookTarget[]; refused: { id: string; reason: string }[] } {
  const named = Array.isArray(args.facings) ? [...new Set(args.facings.map(str).filter(Boolean))] : [];
  const refused: { id: string; reason: string }[] = [];
  const latestRead = (id: string) => {
    const index = day.facingById.get(id);
    if (index === undefined) return undefined;
    const v = day.facings[index]!;
    const i = lastAtOrBefore(v.statusTimes, t);
    return { facing: id, ...(i >= 0 ? { record: v.statusObs[i]!.id } : {}) };
  };
  if (named.length) {
    const targets: LookTarget[] = [];
    for (const id of named) {
      const target = latestRead(id);
      if (target) targets.push(target);
      else refused.push({ id, reason: "There is no facing with this id; copy a facing id from a tool result." });
    }
    return { targets, refused };
  }
  const status = ["low_stock", "both"].includes(str(args.status)) ? str(args.status) : "out_of_stock";
  const rows = (shelfGaps(day, t, { status, limit: MAX_LOOKS }).facings ?? []) as { facing: string; record: string }[];
  return { targets: rows.map((r) => ({ facing: r.facing, record: r.record })), refused };
}

/** What each look saw, beside the shelf read it checked. */
function lookAtShelfTool(day: IndexedDay, t: number, _args: ToolArgs, ctx: ToolContext): ToolResult {
  const run = ctx.looks;
  if (!run) return { error: "The page didn't take any looks." };
  const facings = run.outcomes.map((o) => {
    const index = day.facingById.get(o.target.facing);
    const v = index === undefined ? undefined : day.facings[index];
    const read = o.target.record ? (day.byId.get(o.target.record) as OissRecord<ShelfObservationData> | undefined) : undefined;
    const base = { ...(v ? { ...itemOf(day, v, t), ...where(day, v) } : { facing: o.target.facing }), shelfReadChecked: read && { record: read.id, at: clock(secondsOf(day, read.time)), status: read.data.status && STATUS_LABEL[read.data.status], reportedBy: observer(read) } };
    if (!o.ok) return { ...base, look: "failed", why: o.error };
    const c = crossCheckOf(o.annotation);
    return {
      ...base,
      look: {
        record: o.annotation.id,
        frame: o.evidence?.id ?? o.annotation.data.evidence?.[0],
        at: clock(secondsOf(day, o.annotation.time)),
        model: visionModelName(o.reply.model),
        saw: STATUS_LABEL[o.reply.status],
        confidence: o.reply.confidence,
        reason: o.reply.reason,
        agreesWithShelfRead: read?.data.status ? read.data.status === o.reply.status : undefined,
        crossCheck: c && { verdict: c.verdict, records: c.checks.map((x) => ({ record: x.record, from: x.from, says: x.says, at: clock(secondsOf(day, x.at)), fits: x.agrees })) },
      },
    };
  });
  const taken = run.outcomes.filter((o) => o.ok);
  const differ = taken.filter((o) => o.ok && o.target.record && (day.byId.get(o.target.record) as OissRecord<ShelfObservationData> | undefined)?.data.status !== o.reply.status).length;
  const failed = run.outcomes.length - taken.length;
  const answer = [
    taken.length ? `Looked again at ${plural(taken.length, "facing", "facings")}: ${differ ? `${differ} ${differ === 1 ? "doesn't" : "don't"} match the last shelf read` : "every look matches the last shelf read"}.` : run.outcomes.length ? "No look could be taken." : "There was no facing to look at.",
    taken.length && failed ? `${plural(failed, "more look", "more looks")} failed.` : undefined,
    run.skipped.length ? `${plural(run.skipped.length, "facing was", "facings were")} left out: a question takes at most ${MAX_LOOKS} looks.` : undefined,
  ].filter(Boolean).join(" ");
  return {
    answer,
    facings,
    refused: run.refused.length ? run.refused : undefined,
    note: "Each look is a fresh frame from the facing's shelf camera, read by the vision model named; look.record is the Annotation it made on the shelf read it checked, which cites the frame. A look doesn't change the facing's status: the shelf read still stands, and the look is one more opinion beside it, not proof. When it doesn't match the shelf read, say so and that a person should check before acting. crossCheck says how the look fits the facing's restocking task and any later read.",
  };
}

const pct = (p: number) => `${Math.round(p * 100)}%`;

/**
 * Facings likely to be out of stock at the robot's next pass, from NVIDIA Kumo Relational's forecast,
 * most likely first. Each row names the facing's latest shelf read, which is the record to cite for
 * where it stands now; the chance itself is a forecast, not a record.
 */
function stockForecast(day: IndexedDay, t: number, args: ToolArgs, run: ForecastRun | undefined): ToolResult {
  if (!run) return { error: "The stock forecast isn't available right now." };
  if (run.state !== "ready") return { error: run.state === "not_enough" ? run.reason : `The stock forecast couldn't run: ${run.reason}` };
  const n = int(args.limit, 10);
  const dept = str(args.department).toLowerCase().replaceAll(" ", "_").replaceAll("&", "and");
  const { input, reply, meta } = run;
  const traffic = trafficByZone(day, t);
  const scored = input.predict
    .map((row, i) => ({ v: day.facings[row[0]]!, p: reply.probabilities[i], record: meta.records[i]! }))
    .filter((r): r is { v: FacingView; p: number; record: string } => typeof r.p === "number");
  const inDept = scored.filter(({ v }) => {
    if (!dept) return true;
    const d = itemAt(day, v.facing.gtin, t)?.department ?? "";
    return d === dept || d.includes(dept) || zoneName(day, v.zone).toLowerCase().includes(dept.replaceAll("_", " "));
  });
  inDept.sort((a, b) => b.p - a.p);
  const likely = inDept.filter((r) => r.p >= 0.5).length;
  const possible = inDept.filter((r) => r.p >= 0.25 && r.p < 0.5).length;
  const facings = inDept.slice(0, n).map(({ v, p, record }) => {
    const i = lastAtOrBefore(v.statusTimes, t);
    const obs = v.statusObs[i]!;
    const status = STATUS_LABEL[obs.data.status!];
    const view = (day.tasksByFacing.get(v.facing.id) ?? []).filter((tv) => tv.versions[0]!.data.kind === "replenish" && tv.times[0]! <= t).at(-1);
    const task = view && taskLine(day, view, t);
    const open = task && view && OPEN_STATES.has(taskAt(view, t)!.data.state) ? taskRef(task) : undefined;
    return {
      ...itemOf(day, v, t),
      ...where(day, v),
      chanceOutOfStockAtNextPass: pct(p),
      statusNow: status,
      fillNow: obs.data.fillLevel !== undefined ? pct(obs.data.fillLevel) : undefined,
      lastShelfRead: clock(v.statusTimes[i]!),
      record,
      zoneTrafficLast15Min: traffic.get(v.zone),
      openReplenishmentTask: open,
      routedTo: open ? undefined : routedTo(day, t, "replenish", itemAt(day, v.facing.gtin, t)?.department),
    };
  });
  const hours = meta.passEvery !== undefined ? Math.round((meta.passEvery / 3600) * 10) / 10 : undefined;
  const every = hours === 1 ? "hour" : `${hours} hours`;
  const when = meta.nextPass === undefined || hours === undefined ? "" : meta.passUnderway ? ` (it has passed every ${every} today, and the pass that started about ${clock(meta.nextPass)} is likely under way now)` : ` (it has passed every ${every} today, so about ${clock(meta.nextPass)})`;
  // The likely facings past the ones listed, so a count or range of them comes from here.
  const unlisted = inDept.slice(facings.length).filter((r) => r.p >= 0.5);
  const lo = unlisted.at(-1)?.p;
  const hi = unlisted[0]?.p;
  const top = facings[0];
  const answer = [
    `NVIDIA Kumo Relational scored ${plural(inDept.length, "facing", "facings")} that aren't out of stock${dept ? ` in ${dept.replaceAll("_", " ")}` : ""} for the chance the robot's next pass${when} finds them out of stock.`,
    likely ? `${plural(likely, "facing looks", "facings look")} likely to run out (50% or more).` : "None looks more likely than not to run out.",
    possible ? `${plural(possible, "more facing has", "more facings have")} a 25% to 50% chance.` : undefined,
    top ? `Most at risk: ${top.item}, ${top.chanceOutOfStockAtNextPass}.` : undefined,
  ].filter(Boolean).join(" ");
  return {
    answer,
    forecastBy: "NVIDIA Kumo Relational",
    nextRobotPass: meta.nextPass === undefined ? undefined : meta.passUnderway ? `likely under way now: by today's schedule it started about ${clock(meta.nextPass)}` : `about ${clock(meta.nextPass)}, if the robot keeps today's schedule`,
    learnedFrom: `${plural(meta.passes, "earlier robot pass", "earlier robot passes")} today: ${meta.labeled} facing reads with a known outcome, of which ${meta.ranOut} found the facing out of stock at the next pass.`,
    scored: inDept.length,
    likely,
    possible,
    facings,
    likelyNotListed: unlisted.length && lo !== undefined && hi !== undefined ? `${plural(unlisted.length, "more facing", "more facings")} likely to run out, not listed: ${lo === hi ? pct(lo) : `${pct(lo)} to ${pct(hi)}`} chance` : undefined,
    note: "chanceOutOfStockAtNextPass is the forecast model's chance, learned from today's earlier robot passes; it is a forecast, not a shelf read, so say a facing is likely to run out, never that it is out of stock. Cite each facing's record, its latest shelf read, for where it stands now. Only a low-stock facing with no open task can be proposed for replenishment; for an in-stock facing, say it is one to watch. openReplenishmentTask is a replenishment task already open on the facing; routedTo is the team the store routes replenishment to when none is open.",
  };
}

// The demo's tools; the records agent's are in recordTools.ts.
const RUN: Partial<Record<ToolName, (day: IndexedDay, t: number, args: ToolArgs, ctx: ToolContext) => ToolResult>> = {
  store_summary: (day, t) => storeSummary(day, t),
  shelf_gaps: shelfGaps,
  find_item: findItem,
  store_tasks: storeTasks,
  shelf_tag_issues: (day, t, args) => shelfTagIssues(day, t, args),
  front_end_status: frontEndStatus,
  zone_traffic: zoneTraffic,
  checkout_incidents: checkoutIncidents,
  get_record: getRecord,
  vendor_disagreements: vendorDisagreements,
  compare_stores: (day, t, _args, ctx) => compareStores(day, t, ctx.peers),
  stock_forecast: (day, t, args, ctx) => stockForecast(day, t, args, ctx.forecast),
  look_at_shelf: lookAtShelfTool,
  propose_task: () => ({}),
};

/** Runs one tool for an agent. A tool the agent wasn't given, or bad arguments, come back as an error the model can read. */
export function runTool(day: IndexedDay, t: number, agent: AgentId, name: string, args: ToolArgs, ctx: ToolContext = {}): ToolResult {
  if (!(AGENTS[agent].tools as string[]).includes(name)) return { error: `The ${AGENTS[agent].name} has no tool named ${name}.` };
  try {
    // The Explorer's records agent has tools of its own, built only on what the spec defines.
    if (agent === "records") return runRecordTool(day, t, name, args ?? {}, ctx);
    if (name === "propose_task") return proposeTask(day, t, agent, args ?? {});
    const run = RUN[name as ToolName];
    if (!run) return { error: `The ${AGENTS[agent].name} has no tool named ${name}.` };
    return run(day, t, args ?? {}, ctx);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Every record id that appears anywhere in a tool result, so an answer's citations can be checked. */
export function idsIn(v: unknown, out = new Set<string>()): Set<string> {
  if (typeof v === "string") {
    if (/^(so|zm|sp|ev|inc|task|ev-lp|an|item|price|profile|feed|sales|inv)-/.test(v)) out.add(v);
  } else if (Array.isArray(v)) v.forEach((x) => idsIn(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => idsIn(x, out));
  return out;
}
