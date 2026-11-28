import { useEffect, useState } from "react";
import type { DayFiles } from "./load.ts";
import { FRAME_H, FRAME_W, frameRects, type FrameTruth } from "./shelfFrame.ts";
import type { FrameAsk } from "./frame.worker.ts";

/**
 * Synthetic shelf-camera frames for the page: a worker plays the day again and says which units stand on
 * the shelf, and the page draws that on a canvas as a JPEG, the kind of picture a shelf camera would keep.
 */

export interface ShelfPicture {
  /** The frame, as a JPEG data URL. */
  url: string;
  truth: FrameTruth;
}

let worker: Worker | null = null;
let nextId = 1;
const waiting = new Map<number, { resolve: (t: FrameTruth | null) => void; reject: (e: Error) => void }>();
const cache = new Map<string, Promise<ShelfPicture | null>>();

function frameWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL("./frame.worker.ts", import.meta.url), { type: "module" });
  w.onmessage = (e: MessageEvent<{ id: number; truth?: FrameTruth | null; error?: string }>) => {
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

/** Draws a frame on a canvas and keeps it as a JPEG. */
export function drawFrame(truth: FrameTruth): string {
  const canvas = document.createElement("canvas");
  canvas.width = FRAME_W;
  canvas.height = FRAME_H;
  const ctx = canvas.getContext("2d")!;
  for (const r of frameRects(truth)) {
    ctx.fillStyle = r.fill;
    ctx.fillRect(r.x, r.y, r.w, r.h);
  }
  return canvas.toDataURL("image/jpeg", 0.9);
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
  const p = new Promise<FrameTruth | null>((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    frameWorker().postMessage(ask);
  }).then((truth) => (truth ? { url: drawFrame(truth), truth } : null));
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
