import { clockOf, SECOND_LOOK_EXTENSION, SECOND_LOOK_SOURCE_SUFFIX, taskAt, type Disagreement, type IndexedDay } from "./day.ts";
import { observer, STATUS_LABEL } from "./describe.ts";
import type { OissRecord, ShelfObservationData, ShelfStatus } from "./oiss.ts";

/**
 * The second look's cross-check. A vision model reads only the frame, never what the other sources said, so
 * its answer is checked afterwards against the store's other OISS records about the same facing, none of
 * them images: the latest restocking task on the facing, and the latest shelf read from the robot or a shelf
 * camera since the disagreement began. The check uses only records from before the second look, and goes
 * into the second look's own record so any consumer sees what it was checked against.
 */

export interface CrossCheckItem {
  /** The record checked against. */
  record: string;
  type: "oiss.Task" | "oiss.ShelfObservation";
  /** When that record says what it says. */
  at: string;
  /** What it says, in a few plain words starting with a verb, written to follow `from`. */
  says: string;
  /** Who said it: "the restocking task", "the robot" or a shelf camera. */
  from: string;
  /** Whether it fits the second look's answer. */
  agrees: boolean;
}

export interface CrossCheck {
  /** agrees: every record checked fits. conflicts: at least one doesn't, so a person should look. */
  verdict: "agrees" | "conflicts" | "nothing_to_check";
  checks: CrossCheckItem[];
}

/** Checks a second look's answer, given at store time t, against the facing's other records up to t. */
export function crossCheck(day: IndexedDay, d: Disagreement, t: number, status: ShelfStatus): CrossCheck {
  return crossCheckFacing(day, { facing: d.facing, since: d.t, lookedAgainAt: [d.robot.id, d.other.id] }, t, status);
}

/**
 * The same check for any look at a facing: against its latest restocking task, and the latest shelf read
 * from another source after `since`, leaving out the reads the look was taken to check.
 */
export function crossCheckFacing(day: IndexedDay, look: { facing: number; since: number; lookedAgainAt: string[] }, t: number, status: ShelfStatus): CrossCheck {
  const v = day.facings[look.facing]!;
  const checks: CrossCheckItem[] = [];

  // The latest restocking task raised on the facing by t, as it stood at t.
  const raised = (day.tasksByFacing.get(v.facing.id) ?? []).filter((tv) => tv.times[0]! <= t && tv.versions[0]!.data.kind === "replenish");
  const latest = raised.sort((a, b) => a.times[0]! - b.times[0]!).at(-1);
  const task = latest ? taskAt(latest, t) : undefined;
  if (task) {
    const s = task.data.state;
    const item = (says: string, agrees: boolean): CrossCheckItem => ({ record: task.id, type: "oiss.Task", at: task.time, says, from: "the restocking task", agrees });
    // A restocked shelf has stock on it; an unfinished or impossible restock leaves it short.
    if (s === "done" || s === "verified") checks.push(item(s === "verified" ? "was done and verified" : "was done", status !== "out_of_stock"));
    else if (s === "cancelled" && task.data.resolution?.outcome === "no_backroom_stock") checks.push(item("was cancelled for no stock in the backroom", status !== "in_stock"));
    else if (s === "open" || s === "assigned" || s === "in_progress") checks.push(item(s === "in_progress" ? "was in progress" : `was ${s}`, status !== "in_stock"));
  }

  // The latest shelf read from another source since the read the look checks.
  for (let i = v.statusObs.length - 1; i >= 0; i--) {
    const at = v.statusTimes[i]!;
    if (at > t) continue;
    if (at <= look.since) break;
    const r = v.statusObs[i]!;
    if (r.source.endsWith(SECOND_LOOK_SOURCE_SUFFIX) || !r.data.status || look.lookedAgainAt.includes(r.id)) continue;
    checks.push({ record: r.id, type: "oiss.ShelfObservation", at: r.time, says: `read ${STATUS_LABEL[r.data.status].toLowerCase()}`, from: observer(r), agrees: r.data.status === status });
    break;
  }

  const verdict = !checks.length ? "nothing_to_check" : checks.every((c) => c.agrees) ? "agrees" : "conflicts";
  return { verdict, checks };
}

/** The cross-check kept on a second look's record, if it has one. */
export function crossCheckOf(r: OissRecord<ShelfObservationData>): CrossCheck | undefined {
  const data = r.data.extensions?.[SECOND_LOOK_EXTENSION]?.data as { crossCheck?: CrossCheck } | undefined;
  return data?.crossCheck;
}

/** One sentence on the cross-check, for the facing's details. */
export function crossCheckText(day: IndexedDay, c: CrossCheck): string {
  const part = (x: CrossCheckItem) => `${x.from} ${x.says} at ${clockOf(day, x.at)}`;
  const list = (xs: CrossCheckItem[]) => xs.map(part).join(", and ");
  if (c.verdict === "nothing_to_check") return "No other records about this facing to check it against.";
  if (c.verdict === "agrees") return `Fits the other records: ${list(c.checks)}.`;
  return `Worth checking by hand: ${list(c.checks.filter((x) => !x.agrees))}.`;
}
