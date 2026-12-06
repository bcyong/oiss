import type { Approval } from "./approve.ts";
import { decideGenericTask } from "./assistant/recordTools.ts";
import { STORE_MANAGER, type Proposal } from "./assistant/tools.ts";
import type { IndexedDay } from "./day.ts";
import type { OissRecord, TaskData } from "./oiss.ts";

/**
 * Approval in the Explorer. The demo plays its simulated day again so associates work an approved task; the
 * Explorer has no store to play, so it shows what approval produces instead: the records agent's generic rules
 * check the proposal again against the records as they stand at the chosen time, and the Task record a store's
 * task system would raise is added to the loaded records, where it can be inspected like any other.
 */

/** Who created a task the Explorer's records agent proposed and a person approved. */
export const EXPLORER_CREATOR = "agent:oiss-explorer-records";
const TASK_SCHEMA = "https://raw.githubusercontent.com/bcyong/oiss/v0.3/schemas/v0.3/task.schema.json";

/** Store time t, in seconds since the store's midnight, as an ISO time with the store's offset. */
function isoAt(day: IndexedDay, t: number): string {
  const offset = day.files.records.storeLayout.time.slice(19) || "Z";
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  const minutes = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return `${new Date(day.midnightMs + Math.round(t) * 1000 + minutes * 60_000).toISOString().slice(0, 19)}${offset}`;
}

export function approveInExplorer(day: IndexedDay, t: number, p: Proposal): { record?: OissRecord<TaskData>; result: Approval } {
  const at = Math.floor(t);
  const where = p.location ?? { facing: p.facing || undefined };
  const d = decideGenericTask(day, at, { kind: p.kind, facing: where.facing, fixture: where.fixture, zone: where.zone, basedOn: p.basedOn });
  if (d.decision === "rejected") return { result: { state: "rejected", reason: d.reason, openTask: d.openTask, at } };
  const store = day.files.store;
  const date = day.files.date.replace(/-/g, "");
  const seq = (day.files.records.tasks ?? []).filter((r) => r.data.createdBy === EXPLORER_CREATOR).length + 1;
  const subject = `task-${date}-explorer-${String(seq).padStart(3, "0")}`;
  const record: OissRecord<TaskData> = {
    specversion: "1.0",
    id: `${subject}-v1`,
    source: `urn:oiss:${store}:task-management`,
    type: "oiss.Task",
    time: isoAt(day, at),
    subject,
    dataschema: TASK_SCHEMA,
    datacontenttype: "application/json",
    oissversion: "0.3",
    oissstore: store,
    oissprivacy: "operational",
    data: {
      provenance: { system: "OISS Explorer (an approved proposal)", sourceKind: "task_management", synthetic: true },
      location: d.proposal.location!,
      kind: d.proposal.kind,
      state: "open",
      title: d.proposal.title,
      createdBy: EXPLORER_CREATOR,
      basedOn: [d.proposal.basedOn],
      approval: { approvedBy: STORE_MANAGER, approvedAt: isoAt(day, at) },
    },
  };
  return { record, result: { state: "approved", taskId: record.id, at } };
}
