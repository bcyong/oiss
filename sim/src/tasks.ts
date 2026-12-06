/**
 * Store tasks: the retailer's own task management system raising work from OISS records and
 * following it through to a fix.
 *
 * Tasks are raised only from what the records say, the way a task system that reads OISS would:
 * - replenish: a facing reported out of stock, or a promoted item reported low.
 * - go_back: a misplaced item reported on a facing.
 * - fix_shelf_tag: a shelf tag price that doesn't match the price file.
 * - review_exception: a checkout Incident from loss prevention, for a person to review.
 * - open_lane: front-end waits of three minutes or more with staffed lanes still closed.
 *
 * Associates work the shelf tasks assigned to them: some minutes after assignment they fill the
 * facing from the backroom, clear the go-back or fix the shelf tag (workOrders below), and runDay
 * feeds that work back into the simulated day, so the next shelf scan sees the fix. A recovery
 * round that reaches the facing first does the job instead. Whatever did the work in the ground
 * truth marks the task done; a fill the backroom had no stock for cancels it, since only a store
 * order can fix that. The front-end lead opens lanes on their own judgment, and a task closes when
 * one opens. A task that needs verification closes only when a later record shows the fix, and
 * names that record.
 *
 * A task that ends without a fix, and an exception review, carry a resolution saying how it ended:
 * a replenish task cancelled for no backroom stock, an open-lane task cancelled once the rush has
 * passed, and the reviewer's finding on a checkout exception.
 *
 * Each status change is a new Task record with the same subject (spec/record-types.md).
 */
import type { Department } from "./layout.ts";
import type { Ground, WorkOrder } from "./model.ts";
import { idMaker, type OissRecord, type Provenance, record } from "./records.ts";
import { Rng } from "./rng.ts";

export type TaskKind = "replenish" | "go_back" | "fix_shelf_tag" | "review_exception" | "open_lane";
type TaskState = "open" | "assigned" | "in_progress" | "done" | "verified" | "cancelled";
export type TaskOutcome = "duplicate" | "resolved_elsewhere" | "no_backroom_stock" | "no_longer_needed" | "confirmed_loss" | "customer_paid" | "false_alarm" | "other";

const PROV: Provenance = { system: "Demo Grocery task management", sourceKind: "task_management", synthetic: true };
const CREATED_BY = "system:task-management";

/** Waits at or above this, with a staffed lane still closed, raise an open_lane task. */
export const OPEN_LANE_WAIT_SECONDS = 180;
/** An open_lane task no lane answers within this long is cancelled: the rush has passed. */
const OPEN_LANE_TIMEOUT = 30 * 60;
/** Seconds from the record to the task, and from the task to its assignment. */
const RAISE_DELAY = 30;
const ASSIGN_DELAY = 60;
/** Minutes from assignment until the associate has done the work, by kind of shelf task. */
const WORK_MINUTES: Record<WorkOrder["kind"], [number, number]> = { replenish: [10, 35], go_back: [5, 20], fix_shelf_tag: [15, 45] };

export const TEAM: Partial<Record<Department, string>> = {
  produce: "team:produce",
  dairy: "team:dairy",
  bakery: "team:bakery",
  deli: "team:deli",
  frozen: "team:frozen",
  meat_and_seafood: "team:meat",
};

/**
 * The store's task routing: the team its task system assigns each kind of task to. Shelf tasks go
 * to the team for the item's department, shelf tags to price integrity, exception reviews to asset
 * protection and lane openings to the front end.
 */
export function routeTask(kind: TaskKind, department?: string): string {
  if (kind === "fix_shelf_tag") return "team:price-integrity";
  if (kind === "review_exception") return "team:asset-protection";
  if (kind === "open_lane") return "team:front-end";
  return (department && TEAM[department as Department]) || "team:grocery";
}

/** Of the checkout exceptions the reviewer finds real, the share where the shopper paid once stopped at the lane. */
const CUSTOMER_PAID_SHARE = 0.35;

interface Resolution {
  outcome: TaskOutcome;
  note?: string;
}

interface Step {
  t: number;
  state: TaskState;
  verifiedBy?: string;
  resolution?: Resolution;
}

interface Plan {
  kind: TaskKind;
  /** Shelf tasks: the facing, and when the associate will have done the work if nothing does it first. */
  facing?: string;
  workAt?: number;
  title: string;
  location: Record<string, string>;
  assignedTo: string;
  basedOn: string[];
  /** Who raised it, when not the task system itself. */
  createdBy?: string;
  /** Who approved it before it was raised, and when (seconds since midnight). */
  approval?: { by: string; t: number };
  verify: boolean;
  steps: Step[];
}

type Obs = OissRecord<{
  window: { end: string };
  location: Record<string, string>;
  status?: string;
  flags?: string[];
  tagPrice?: { amount: number };
}>;

/** Where on a facing the work is, without the camera that saw it. */
const facingLocation = (loc: Record<string, string>) => {
  const { camera: _camera, point: _point, ...rest } = loc as Record<string, string> & { point?: unknown };
  return rest;
};

const EXCEPTION: Record<string, string> = { non_scan: "non-scan", ticket_switching: "ticket switch", bottom_of_basket: "bottom-of-basket miss", sweethearting: "sweethearting" };

/** lane-06 -> Lane 6, sco-02 -> self-checkout 2. */
function laneName(id: string): string {
  const m = /^(lane|sco)-0*(\d+)$/.exec(id);
  if (!m) return id || "the front end";
  return m[1] === "lane" ? `Lane ${m[2]}` : `self-checkout ${m[2]}`;
}

/**
 * The shelf work associates do for the day's tasks: for each replenish, go-back and shelf-tag task,
 * the time its associate does the work, unless a recovery round did it first. runDay runs the day
 * again with these until they stop changing.
 */
export function workOrders(g: Ground, shelfObservations: OissRecord[]): WorkOrder[] {
  const out: WorkOrder[] = [];
  for (const p of shelfPlans(g, shelfObservations)) {
    if (p.workAt === undefined || p.workAt >= g.close) continue;
    const finished = p.steps.find((s) => s.state === "done" || s.state === "cancelled");
    if (finished && finished.t < p.workAt) continue;
    out.push({ kind: p.kind as WorkOrder["kind"], facing: p.facing!, t: p.workAt });
  }
  return out.sort((a, b) => a.t - b.t || (a.facing < b.facing ? -1 : a.facing > b.facing ? 1 : a.kind < b.kind ? -1 : 1));
}

function shelfPlans(g: Ground, shelfObservations: OissRecord[]): Plan[] {
  const { clock, catalog, layout } = g;
  const last = 86_399;
  const sec = (iso: string) => (Date.parse(iso) - clock.epochMs(0)) / 1000;
  const fixtureDept = new Map(layout.fixtures.map((f) => [f.id, f.department]));
  const slotFixture = new Map(layout.slots.map((s) => [s.id, s.fixture]));
  const teamFor = (kind: TaskKind, facing: string) => routeTask(kind, fixtureDept.get(slotFixture.get(facing) ?? ""));
  const itemAt = (facing: string) => {
    const pos = catalog.byFacing.get(facing);
    return pos ? catalog.byGtin.get(pos.gtin) : undefined;
  };
  const plans: Plan[] = [];
  const requested = new Map<string, Ground["config"]["requestedTasks"]>();
  for (const q of g.config.requestedTasks) requested.set(q.facing, [...(requested.get(q.facing) ?? []), q]);
  const recovery = new Map<string, Ground["recoveryWork"]>();
  for (const w of g.recoveryWork) recovery.set(w.facing, [...(recovery.get(w.facing) ?? []), w]);

  // ---- shelf work, facing by facing ----
  const byFacing = new Map<string, { t: number; r: Obs }[]>();
  for (const r of shelfObservations as Obs[]) {
    const f = r.data.location.facing;
    if (!f) continue;
    const list = byFacing.get(f) ?? [];
    list.push({ t: sec(r.data.window.end), r });
    byFacing.set(f, list);
  }
  for (const [facing, list] of [...byFacing].sort(([a], [b]) => (a < b ? -1 : 1))) {
    list.sort((a, b) => a.t - b.t || (a.r.id < b.r.id ? -1 : 1));
    const item = itemAt(facing);
    const name = item?.name ?? facing;
    const busyUntil: Record<"replenish" | "go_back" | "fix_shelf_tag", number> = { replenish: -1, go_back: -1, fix_shelf_tag: -1 };

    const asks = [...(requested.get(facing) ?? [])].sort((a, b) => a.t - b.t);
    let at = 0;
    const raiseAt = (from: number, location: Obs["data"]["location"], by: { basedOn: string[]; createdBy?: string; approvedBy?: string }) => (kind: keyof typeof busyUntil, title: string, done: number | undefined, verifiedBy: (after: number) => { t: number; id: string } | undefined, cancelled?: number) => {
        const t = from;
        if (t <= busyUntil[kind]) return;
        // A task someone asked for is raised when they ask; the task system raises its own a little after the record.
        const created = by.createdBy ? t : t + RAISE_DELAY;
        const steps: Step[] = [
          { t: created, state: "open" },
          { t: created + ASSIGN_DELAY, state: "assigned" },
        ];
        let end = Infinity;
        if (cancelled !== undefined && cancelled < last) {
          steps.push({ t: Math.max(cancelled, created + ASSIGN_DELAY + 1), state: "cancelled", resolution: { outcome: "no_backroom_stock", note: "The facing needs a store order." } });
          // No backroom stock: only a store order fixes it, so the facing gets no more replenish tasks today.
          end = Infinity;
        } else if (done !== undefined && done < last) {
          const doneAt = Math.max(done, created + ASSIGN_DELAY + 1);
          steps.push({ t: doneAt, state: "done" });
          const check = verifiedBy(doneAt);
          if (check) {
            steps.push({ t: Math.max(check.t + RAISE_DELAY, doneAt + 1), state: "verified", verifiedBy: check.id });
            end = check.t;
          }
        }
        busyUntil[kind] = end;
        const [lo, hi] = WORK_MINUTES[kind];
        const workAt = Math.round(created + ASSIGN_DELAY + 60 * new Rng(g.config.seed).fork(`task-work:${kind}:${facing}:${created}`).uniform(lo, hi));
        plans.push({ kind, facing, workAt, title, location: facingLocation(location), assignedTo: teamFor(kind, facing), basedOn: by.basedOn, ...(by.createdBy ? { createdBy: by.createdBy } : {}), ...(by.approvedBy ? { approval: { by: by.approvedBy, t } } : {}), verify: true, steps });
      };
    // Requested tasks at or before a record are raised before the task system reads that record, so its own
    // task for the same work waits until the requested one is through.
    const requestsUpTo = (until: number) => {
      while (at < asks.length && asks[at]!.t <= until) {
        const q = asks[at++]!;
        const seen = list.filter((o) => o.t <= q.t).at(-1) ?? list[0]!;
        work(q.kind, q.t, q.t, raiseAt(q.t, seen.r.data.location, { basedOn: q.basedOn, createdBy: q.createdBy, ...(q.approvedBy ? { approvedBy: q.approvedBy } : {}) }));
      }
    };
    const next = (after: number, ok: (o: Obs) => boolean) => {
      const hit = list.find((o) => o.t > after && ok(o.r));
      return hit ? { t: hit.t, id: hit.r.id } : undefined;
    };
    // The work one kind of shelf task asks for, as the day played out from time t, for a task raised at created.
    function work(kind: keyof typeof busyUntil, t: number, created: number, raise: ReturnType<typeof raiseAt>) {
      if (kind === "replenish") {
        // The associate works it in the next recovery round that reaches the facing: done if the backroom
        // had stock, cancelled if it had none, since only a store order can fix that.
        const w = recovery.get(facing)?.find((x) => x.t > created + ASSIGN_DELAY);
        raise("replenish", `Replenish ${name}`, w && w.units > 0 ? w.t : undefined, (after) => next(after, (o) => o.data.status === "in_stock"), w && w.units === 0 ? w.t : undefined);
      } else if (kind === "go_back") {
        const fault = g.faultsAt(facing, t).find((f) => f.kind === "misplaced_item");
        raise("go_back", `Clear a go-back from the ${name} facing`, fault?.end ?? undefined, (after) => next(after, (o) => o.data.status !== undefined && !(o.data.flags ?? []).includes("misplaced_item")));
      } else {
        const fault = g.faultsAt(facing, t).find((f) => f.kind === "price_mismatch");
        raise("fix_shelf_tag", `Fix the shelf tag for ${name}`, fault?.end ?? undefined, (after) => next(after, (o) => o.data.tagPrice !== undefined && !(o.data.flags ?? []).includes("price_mismatch")));
      }
    }

    for (const { t, r } of list) {
      requestsUpTo(t);
      const flags = r.data.flags ?? [];
      const raise = raiseAt(t, r.data.location, { basedOn: [r.id] });
      const created = t + RAISE_DELAY;
      if (r.data.status === "out_of_stock" || (r.data.status === "low_stock" && item?.promo)) work("replenish", t, created, raise);
      if (flags.includes("misplaced_item")) work("go_back", t, created, raise);
      if (flags.includes("price_mismatch")) work("fix_shelf_tag", t, created, raise);
    }
    requestsUpTo(Infinity);
  }

  return plans;
}

/**
 * reviewFinds says, for each Incident id, whether the exception really happened, which is what a
 * reviewer watching the clip finds. Without it, every review is resolved as a false alarm.
 */
export function storeTasks(g: Ground, shelfObservations: OissRecord[], zoneMetrics: OissRecord[], incidents: OissRecord[], reviewFinds: ReadonlyMap<string, boolean> = new Map()): OissRecord[] {
  const { clock, layout } = g;
  const store = layout.store.id;
  const last = 86_399;
  const sec = (iso: string) => (Date.parse(iso) - clock.epochMs(0)) / 1000;
  const plans = shelfPlans(g, shelfObservations);

  // ---- checkout exceptions, for a person to review ----
  for (const r of incidents as OissRecord<{ location: Record<string, string>; incidentType: string }>[]) {
    const t = sec(r.time);
    const rng = new Rng(g.config.seed).fork(`task-review:${r.id}`);
    const created = t + RAISE_DELAY;
    const done = Math.min(last, created + ASSIGN_DELAY + Math.round(rng.uniform(8, 40) * 60));
    const steps: Step[] = [
      { t: created, state: "open" },
      { t: created + ASSIGN_DELAY, state: "assigned" },
    ];
    if (done > created + ASSIGN_DELAY) {
      const real = reviewFinds.get(r.id) ?? false;
      const resolution: Resolution = !real
        ? { outcome: "false_alarm", note: "The clip shows every item paid for." }
        : rng.chance(CUSTOMER_PAID_SHARE)
          ? { outcome: "customer_paid", note: "The shopper paid for the item at the lane." }
          : { outcome: "confirmed_loss", note: "The clip shows the item left unpaid." };
      steps.push({ t: done, state: "done", resolution });
    }
    const what = EXCEPTION[r.data.incidentType] ?? r.data.incidentType.replaceAll("_", " ");
    const lane = laneName(r.data.location.fixture ?? "");
    plans.push({ kind: "review_exception", title: `Review a possible ${what} at ${lane}`, location: { ...r.data.location }, assignedTo: routeTask("review_exception"), basedOn: [r.id], verify: false, steps });
  }

  // ---- the front end ----
  const staffedLanes = layout.lanes.filter((l) => l.kind === "staffed").length;
  type Metric = OissRecord<{ window: { end: string }; metrics: { avgWaitSeconds?: number; openLanes?: number; queueLength?: number } }>;
  const front = (zoneMetrics as Metric[]).filter((r) => r.subject === "front-end").map((r) => ({ t: sec(r.data.window.end), r }));
  let laneBusyUntil = -1;
  for (const { t, r } of front) {
    const { avgWaitSeconds = 0, openLanes = staffedLanes } = r.data.metrics;
    if (t <= laneBusyUntil || avgWaitSeconds < OPEN_LANE_WAIT_SECONDS || openLanes >= staffedLanes) continue;
    const created = t + RAISE_DELAY;
    const steps: Step[] = [
      { t: created, state: "open" },
      { t: created + ASSIGN_DELAY, state: "assigned" },
    ];
    const opened = g.frontEnd.find((s) => s.t > created && s.t <= created + OPEN_LANE_TIMEOUT && s.openLanes > openLanes);
    if (opened) {
      const doneAt = Math.max(opened.t, created + ASSIGN_DELAY + 1);
      steps.push({ t: doneAt, state: "done" });
      const check = front.find((m) => m.t > doneAt && (m.r.data.metrics.openLanes ?? 0) > openLanes);
      if (check) steps.push({ t: Math.max(check.t + RAISE_DELAY, doneAt + 1), state: "verified", verifiedBy: check.r.id });
      laneBusyUntil = check ? check.t : Infinity;
    } else {
      steps.push({ t: Math.min(last, created + OPEN_LANE_TIMEOUT), state: "cancelled", resolution: { outcome: "no_longer_needed", note: "No lane opened before the rush passed." } });
      laneBusyUntil = created + OPEN_LANE_TIMEOUT;
    }
    plans.push({ kind: "open_lane", title: "Open another staffed lane", location: { zone: "front-end" }, assignedTo: routeTask("open_lane"), basedOn: [r.id], verify: true, steps });
  }

  // Number tasks by when they were raised, so a change late in the day leaves earlier ids as they were.
  plans.sort((a, b) => a.steps[0]!.t - b.steps[0]!.t || (a.basedOn[0]! < b.basedOn[0]! ? -1 : 1) || (a.kind < b.kind ? -1 : 1));
  const nextId = idMaker("task", clock.date);
  const out: OissRecord[] = [];
  for (const p of plans) {
    const subject = nextId();
    p.steps.forEach((s, i) => {
      if (s.t > last) return;
      out.push(
        record("Task", {
          id: `${subject}-v${i + 1}`,
          source: `urn:oiss:${store}:task-management`,
          time: clock.iso(s.t),
          subject,
          store,
          privacy: "operational",
          data: {
            provenance: PROV,
            location: p.location,
            kind: p.kind,
            state: s.state,
            title: p.title,
            createdBy: p.createdBy ?? CREATED_BY,
            ...(s.state === "open" ? {} : { assignedTo: p.assignedTo }),
            basedOn: p.basedOn,
            // Every record of an approved task carries the same approval, so the newest still says who approved it.
            ...(p.approval ? { approval: { approvedBy: p.approval.by, approvedAt: clock.iso(p.approval.t) } } : {}),
            verification: s.verifiedBy ? { required: p.verify, verifiedBy: s.verifiedBy } : { required: p.verify },
            ...(s.resolution ? { resolution: { ...s.resolution, resolvedBy: p.assignedTo, resolvedAt: clock.iso(s.t) } } : {}),
          },
        }),
      );
    });
  }
  return out.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.id < b.id ? -1 : 1));
}
