import { lossPreventionDay, runDay, type Ground, type Injection, type RequestedTask } from "@oiss/sim";
import { clipTruth } from "./checkoutClip.ts";
import { frameTruth } from "./shelfFrame.ts";

// Draws shelf-camera frames and checkout clips for the page. The page's own day holds only OISS records, so
// this worker plays the same day again (same seed, date, injected faults and approved tasks) and keeps the
// simulator's shelf and checkouts, then answers which units stand on a section of shelf at a moment, or
// what happened at a lane over a clip's window. Only that answer leaves the worker.
let key = "";
let ground: Ground | null = null;
let lp: ReturnType<typeof lossPreventionDay> | null = null;

export interface FrameAsk {
  id: number;
  seed: number;
  date: string;
  injections: Injection[];
  requested: RequestedTask[];
  /** A shelf frame of this facing at t. */
  facing?: string;
  t?: number;
  /** A checkout clip for this vendor alert, at this lane, over this window. */
  clip?: { alert: string; lane: string; start: number; end: number };
}

self.onmessage = (e: MessageEvent<FrameAsk>) => {
  const a = e.data;
  try {
    const k = JSON.stringify([a.seed, a.date, a.injections, a.requested]);
    if (k !== key || !ground) {
      ground = runDay({ seed: a.seed, date: a.date, injections: a.injections, requestedTasks: a.requested }).ground;
      lp = null;
      key = k;
    }
    if (a.clip) {
      lp ??= lossPreventionDay(ground);
      self.postMessage({ id: a.id, truth: clipTruth(ground, lp.alerts, lp.realByAlert, a.clip.alert, a.clip.lane, a.clip.start, a.clip.end) });
    } else {
      self.postMessage({ id: a.id, truth: a.facing === undefined || a.t === undefined ? null : frameTruth(ground, a.facing, a.t) });
    }
  } catch (err) {
    self.postMessage({ id: a.id, error: err instanceof Error ? err.message : String(err) });
  }
};
