import { runDay, type Ground, type Injection, type RequestedTask } from "@oiss/sim";
import { frameTruth } from "./shelfFrame.ts";

// Draws shelf-camera frames for the page. The page's own day holds only OISS records, so this worker plays
// the same day again (same seed, date, injected faults and approved tasks) and keeps the simulator's shelf,
// then answers which units stand on a section of shelf at a moment. Only that section leaves the worker.
let key = "";
let ground: Ground | null = null;

export interface FrameAsk {
  id: number;
  seed: number;
  date: string;
  injections: Injection[];
  requested: RequestedTask[];
  facing: string;
  t: number;
}

self.onmessage = (e: MessageEvent<FrameAsk>) => {
  const a = e.data;
  try {
    const k = JSON.stringify([a.seed, a.date, a.injections, a.requested]);
    if (k !== key || !ground) {
      ground = runDay({ seed: a.seed, date: a.date, injections: a.injections, requestedTasks: a.requested }).ground;
      key = k;
    }
    self.postMessage({ id: a.id, truth: frameTruth(ground, a.facing, a.t) });
  } catch (err) {
    self.postMessage({ id: a.id, error: err instanceof Error ? err.message : String(err) });
  }
};
