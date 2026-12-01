import { useEffect, useState } from "react";
import type { DayFiles } from "./load.ts";
import { closeUpRects, FRAME_H, FRAME_W, frameRects, type FrameRect, type FrameTruth } from "./shelfFrame.ts";
import type { FrameAsk } from "./frame.worker.ts";
import type { ClipTruth } from "./checkoutClip.ts";

/**
 * Synthetic shelf-camera frames for the page: a worker plays the day again and says which units stand on
 * the shelf, and the page draws that on a canvas as a JPEG, the kind of picture a shelf camera would keep.
 */

export interface ShelfPicture {
  /** The frame, as a JPEG data URL. */
  url: string;
  /** A close-up of the outlined facing, as a JPEG data URL: what NVIDIA Cosmos is shown. */
  closeUp: string;
  truth: FrameTruth;
}

let worker: Worker | null = null;
let nextId = 1;
const waiting = new Map<number, { resolve: (t: unknown) => void; reject: (e: Error) => void }>();
const cache = new Map<string, Promise<ShelfPicture | null>>();

function frameWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL("./frame.worker.ts", import.meta.url), { type: "module" });
  w.onmessage = (e: MessageEvent<{ id: number; truth?: unknown; error?: string }>) => {
    const p = waiting.get(e.data.id);
    waiting.delete(e.data.id);
    if (!p) return;
    if (e.data.error) p.reject(new Error(e.data.error));
    else p.resolve(e.data.truth ?? null);
  };
  w.onerror = (e) => {
    for (const p of waiting.values()) p.reject(new Error(e.message || "The frame worker stopped"));
    waiting.clear();
    worker = null;
    w.terminate();
  };
  worker = w;
  return w;
}

function askWorker<T>(ask: FrameAsk): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    waiting.set(ask.id, { resolve: (t) => resolve((t ?? null) as T | null), reject });
    frameWorker().postMessage(ask);
  });
}

const replay = (files: DayFiles) => ({
  seed: files.seed,
  date: files.date,
  injections: (files.injected ?? []).map((f) => ({ kind: f.kind, facing: f.facing, t: f.start })),
  requested: files.requested ?? [],
});

/** Draws rectangles on a canvas and keeps the picture as a JPEG. */
function drawRects(rects: FrameRect[], w: number, h: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  for (const r of rects) {
    ctx.fillStyle = r.fill;
    ctx.fillRect(r.x, r.y, r.w, r.h);
  }
  return canvas.toDataURL("image/jpeg", 0.9);
}

/** Draws a frame on a canvas and keeps it as a JPEG. */
export function drawFrame(truth: FrameTruth): string {
  return drawRects(frameRects(truth), FRAME_W, FRAME_H);
}

/** Draws the close-up of a frame's outlined facing and keeps it as a JPEG. */
export function drawCloseUp(truth: FrameTruth): string {
  const c = closeUpRects(truth);
  return drawRects(c.rects, c.w, c.h);
}

/** The frame a shelf camera would have taken of a facing at time t, from the simulator's own shelf. */
export function shelfPicture(files: DayFiles, facing: string, t: number): Promise<ShelfPicture | null> {
  const injections = (files.injected ?? []).map((f) => ({ kind: f.kind, facing: f.facing, t: f.start }));
  const requested = files.requested ?? [];
  const at = Math.floor(t);
  const k = JSON.stringify([files.seed, files.date, injections, requested, facing, at]);
  const hit = cache.get(k);
  if (hit) return hit;
  const id = nextId++;
  const ask: FrameAsk = { id, seed: files.seed, date: files.date, injections, requested, facing, t: at };
  const p = askWorker<FrameTruth>(ask).then((truth) => (truth ? { url: drawFrame(truth), closeUp: drawCloseUp(truth), truth } : null));
  p.catch(() => cache.delete(k));
  if (cache.size > 200) cache.clear();
  cache.set(k, p);
  return p;
}

/** A frame for a component: undefined while it is drawn, null when there is none to draw. */
export function useShelfPicture(files: DayFiles, facing: string | undefined, t: number): ShelfPicture | null | undefined {
  const [picture, setPicture] = useState<{ key: string; value: ShelfPicture | null } | undefined>();
  const key = `${files.seed}|${files.date}|${files.injected?.length ?? 0}|${files.requested?.length ?? 0}|${facing}|${Math.floor(t)}`;
  useEffect(() => {
    if (!facing || typeof Worker === "undefined") return;
    let live = true;
    shelfPicture(files, facing, t).then(
      (value) => live && setPicture({ key, value }),
      () => live && setPicture({ key, value: null }),
    );
    return () => {
      live = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!facing || typeof Worker === "undefined") return null;
  return picture?.key === key ? picture.value : undefined;
}

const clips = new Map<string, Promise<ClipTruth | null>>();

/** What a checkout clip would have recorded at a lane over its window, from the simulator's own checkout. */
export function checkoutClip(files: DayFiles, alert: string, lane: string, start: number, end: number): Promise<ClipTruth | null> {
  const r = replay(files);
  const k = JSON.stringify([r, alert, lane, Math.round(start), Math.round(end)]);
  const hit = clips.get(k);
  if (hit) return hit;
  const p = askWorker<ClipTruth>({ id: nextId++, ...r, clip: { alert, lane, start, end } });
  p.catch(() => clips.delete(k));
  if (clips.size > 50) clips.clear();
  clips.set(k, p);
  return p;
}

/** A checkout clip for a component: undefined while it is worked out, null when there is none to draw. */
export function useCheckoutClip(files: DayFiles, alert: string | null, lane: string | undefined, start: number, end: number): ClipTruth | null | undefined {
  const [clip, setClip] = useState<{ key: string; value: ClipTruth | null } | undefined>();
  const key = `${files.seed}|${files.date}|${files.injected?.length ?? 0}|${files.requested?.length ?? 0}|${alert}|${lane}|${Math.round(start)}`;
  const ok = !!alert && !!lane && typeof Worker !== "undefined";
  useEffect(() => {
    if (!ok) return;
    let live = true;
    checkoutClip(files, alert!, lane!, start, end).then(
      (value) => live && setClip({ key, value }),
      () => live && setClip({ key, value: null }),
    );
    return () => {
      live = false;
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!ok) return null;
  return clip?.key === key ? clip.value : undefined;
}
