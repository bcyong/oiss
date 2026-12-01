import { approveTask, type Approval, type Simulate } from "./approve.ts";
import { SAMPLE_QUESTIONS, recordsQuestions } from "./assistant/agents.ts";
import type { LookOutcome, LookTarget } from "./assistant/look.ts";
import { SECOND_LOOK_LIMITS } from "./assistant/secondLookShared.ts";
import type { Proposal, ProposalKind } from "./assistant/tools.ts";
import { secondsOf, type IndexedDay } from "./day.ts";
import { approveInExplorer } from "./explorerApprove.ts";
import type { DayFiles } from "./load.ts";
import type { OissRecord, TaskData } from "./oiss.ts";
import { lookAt, lookAtShelf } from "./secondLook.ts";
import { shelfPicture } from "./shelfPicture.ts";

/**
 * What the Store Operations Assistant can do to a store, the same in the demo and the Explorer. Both pages run
 * the same agents over the same records; what an action does depends only on where the day came from:
 *
 * - A simulated day (the demo, or the Explorer's sample day, which is the simulator's golden day): a look takes
 *   a fresh frame from the simulator's shelf, or draws the frame an Evidence record points to; approving a task
 *   plays the day again so associates work it and a later shelf read confirms it; and the district's other
 *   stores are simulated for comparison.
 * - A day loaded from files: a look reads the image file an Evidence record points to, when it was loaded;
 *   approving a task adds the Task record the store's task system would raise; and there are no other stores.
 */

/** Whether a day came from the simulator, which can draw its shelves and play it again. */
export const simulated = (day: IndexedDay) => day.files.origin !== "imported";

/** The kinds of task the simulated store's task system can raise at a facing, and so play again. */
const SIMULATED_KINDS = new Set<ProposalKind>(["replenish", "go_back", "fix_shelf_tag"]);

/** A loaded image as a JPEG data URL small enough for the vision model: at most 1280 pixels on its long side. */
export async function asJpeg(url: string): Promise<string> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.85, 0.7, 0.5]) {
    const data = canvas.toDataURL("image/jpeg", quality);
    // A data URL's base64 is about 4/3 of the bytes it holds.
    if ((data.length * 3) / 4 < SECOND_LOOK_LIMITS.maxImageBytes * 0.9) return data;
  }
  throw new Error("The image is too large to send to the vision model.");
}

/**
 * Takes the looks an agent asked for, numbered from seq: the image an Evidence record points to, or a fresh frame
 * of the facing. Returns each look's records; the page adds them to the day.
 */
export async function takeLooks(day: IndexedDay, targets: LookTarget[], at: number, seq: number, mediaFor?: (uri: string) => string | undefined): Promise<LookOutcome[]> {
  return Promise.all(
    targets.map(async (target, i): Promise<LookOutcome> => {
      const n = seq + i;
      try {
        if (!target.evidence) {
          if (!simulated(day)) return { target, ok: false, error: "These records come with no simulator to take a fresh frame; look_at_evidence reads the images the records point to." };
          return await lookAtShelf(day, target, at, n);
        }
        const ev = day.evidence.get(target.evidence);
        if (!ev) return { target, ok: false, error: "That Evidence record isn't in the records." };
        if (simulated(day)) {
          const drawn = await shelfPicture(day.files, target.facing, secondsOf(day, ev.data.window.end));
          if (!drawn) return { target, ok: false, error: "Couldn't draw the frame this Evidence record points to." };
          return await lookAt(day, target, at, n, { image: drawn.url, closeUp: drawn.closeUp });
        }
        const media = mediaFor?.(ev.data.uri);
        if (!media) return { target, ok: false, error: `The image ${ev.data.uri} wasn't loaded with the records, so there is nothing to look at.` };
        return await lookAt(day, target, at, n, { image: await asJpeg(media) });
      } catch (err) {
        return { target, ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}

/**
 * Approves a proposed task. On a simulated day the store's task system raises it and the day is played again, so
 * associates work it (files is the new day); on a loaded day, the Task record is added (record).
 */
export async function approveProposal(day: IndexedDay, t: number, p: Proposal, simulate: Simulate): Promise<{ files?: DayFiles; record?: OissRecord<TaskData>; result: Approval }> {
  if (!simulated(day)) return approveInExplorer(day, t, p);
  if (!SIMULATED_KINDS.has(p.kind as ProposalKind) || !p.facing) return { result: { state: "rejected", reason: `The store's task system takes replenish, go-back and shelf-tag tasks at a facing, so it can't raise a ${p.kind.replaceAll("_", " ")} task here.`, at: Math.floor(t) } };
  return approveTask(day, t, p, simulate);
}

/** The questions both pages suggest: the agents' questions the loaded records can answer, then questions about the records. */
export function suggestedQuestions(day: IndexedDay): string[] {
  const types = new Set(day.stream.map((r) => r.type));
  const has = (t: string) => types.has(`oiss.${t}`);
  const needs: Record<string, string[]> = {
    "Do we need another lane open at the front end?": ["ZoneMetric"],
    "Which checkout exceptions need review?": ["Incident"],
  };
  const agents = SAMPLE_QUESTIONS.filter((q) => {
    if (/district/.test(q)) return simulated(day);
    return (needs[q] ?? ["ShelfObservation"]).every(has);
  });
  const fromRecords = recordsQuestions(types);
  const records = [fromRecords[0]!, ...(has("StoreProfile") ? ["What are the store's hours, teams and rules?"] : []), ...fromRecords.filter((q) => /shelf images/.test(q))];
  return [...agents, ...records];
}
