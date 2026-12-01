import { useEffect, useRef, useState, type ReactElement } from "react";
import { alertIdOf, clipFrame, type ClipTruth } from "./checkoutClip.ts";
import { clockOf, secondsOf, type IndexedDay } from "./day.ts";
import { checkoutName, humanize, itemNameAt } from "./describe.ts";
import type { EvidenceData, OissRecord, ShelfObservationData } from "./oiss.ts";
import { FRAME_H, FRAME_W } from "./shelfFrame.ts";
import { useCheckoutClip, useShelfPicture } from "./shelfPicture.ts";

/** A small deterministic number from a string, so a placeholder looks the same every time. */
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * A drawn stand-in for a shelf image. The synthetic store has no camera frames, so the Evidence
 * record's media does not exist; this draws the bay it would show, with the observed facing
 * filled to the fill level that the backed ShelfObservation reported.
 */
function Placeholder({ seed, fill, status }: { seed: string; fill: number; status: string }) {
  const h = hash(seed);
  const levels = 4;
  const cols = 6;
  const target = { level: h % levels, col: (h >>> 4) % cols };
  const boxes: ReactElement[] = [];
  for (let l = 0; l < levels; l++) {
    for (let c = 0; c < cols; c++) {
      const x0 = 14 + c * 49;
      const y0 = 18 + l * 38;
      const isTarget = l === target.level && c === target.col;
      const units = isTarget ? Math.round(fill * 6) : 4 + ((h >> ((l * cols + c) % 24)) & 1) + ((h >> ((l + c) % 20)) & 1);
      for (let u = 0; u < units; u++) {
        boxes.push(<rect key={`${l}-${c}-${u}`} className={isTarget ? "ev-item target" : "ev-item"} x={x0 + 2 + u * 7} y={y0 + 6} width={6} height={22} rx={1} style={{ opacity: isTarget ? 1 : 0.55 + ((h >> (u + c)) & 3) * 0.1 }} />);
      }
      if (isTarget) boxes.push(<rect key="frame" className={`ev-frame ${status}`} x={x0} y={y0 + 2} width={46} height={30} rx={2} />);
    }
  }
  return (
    <svg className="ev-image" viewBox="0 0 320 180" role="img" aria-label="Placeholder shelf image">
      <rect className="ev-bg" width={320} height={180} />
      {Array.from({ length: levels + 1 }, (_, l) => (
        <rect key={l} className="ev-shelf" x={10} y={16 + l * 38} width={300} height={3} />
      ))}
      {boxes}
      <text className="ev-watermark" x={160} y={172} textAnchor="middle">
        PLACEHOLDER IMAGE
      </text>
    </svg>
  );
}

/**
 * A drawn stand-in for a checkout clip: the lane from above, the belt with the order on it, a
 * blurred shopper and cashier, and a playback bar. There is no footage behind it.
 */
function ClipPlaceholder({ seed, seconds, self }: { seed: string; seconds: number; self: boolean }) {
  const h = hash(seed);
  const items: ReactElement[] = [];
  const count = 5 + (h % 4);
  for (let i = 0; i < count; i++) {
    const w = 12 + ((h >>> (i * 3)) & 7) * 2;
    items.push(<rect key={i} className={i === (h >>> 8) % count ? "ev-item target" : "ev-item"} x={70 + i * 26} y={self ? 64 : 58 + ((h >>> i) & 3) * 3} width={w} height={14 + ((h >>> (i + 5)) & 3) * 3} rx={2} />);
  }
  const length = `0:${String(Math.round(seconds)).padStart(2, "0")}`;
  return (
    <svg className="ev-image" viewBox="0 0 320 180" role="img" aria-label="Placeholder checkout clip">
      <defs>
        <filter id="ev-blur">
          <feGaussianBlur stdDeviation="6" />
        </filter>
      </defs>
      <rect className="ev-bg" width={320} height={180} />
      <rect className="ev-belt" x={56} y={52} width={self ? 120 : 210} height={40} rx={3} />
      <rect className="ev-counter" x={self ? 186 : 274} y={44} width={self ? 60 : 36} height={56} rx={3} />
      {items}
      <ellipse className="ev-person" cx={150} cy={124} rx={26} ry={18} filter="url(#ev-blur)" />
      {!self && <ellipse className="ev-person" cx={292} cy={28} rx={18} ry={14} filter="url(#ev-blur)" />}
      <rect className="ev-bar" x={10} y={150} width={300} height={4} rx={2} />
      <rect className="ev-bar-done" x={10} y={150} width={225} height={4} rx={2} />
      <path className="ev-play" d="M14,160 L14,172 L24,166 Z" />
      <text className="ev-time" x={306} y={170} textAnchor="end">
        0:15 / {length}
      </text>
      <text className="ev-watermark" x={160} y={24} textAnchor="middle">
        PLACEHOLDER CLIP
      </text>
    </svg>
  );
}

/** Draws one moment of a checkout clip on a canvas, with the blurred people and the camera's burned-in text. */
function paintClip(ctx: CanvasRenderingContext2D, clip: ClipTruth, t: number) {
  const f = clipFrame(clip, t);
  for (const r of f.rects) {
    ctx.fillStyle = r.fill;
    ctx.fillRect(r.x, r.y, r.w, r.h);
  }
  // People are blurred before a clip leaves the store, so each is a soft shape seen from above.
  for (const p of f.people) {
    const g = ctx.createRadialGradient(p.x, p.y, p.r * 0.2, p.x, p.y, p.r);
    g.addColorStop(0, "rgba(150, 140, 132, 0.95)");
    g.addColorStop(0.6, "rgba(120, 112, 106, 0.7)");
    g.addColorStop(1, "rgba(120, 112, 106, 0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.font = "600 15px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textBaseline = "top";
  ctx.fillStyle = "rgba(0, 0, 0, 0.5)";
  ctx.fillRect(8, 8, ctx.measureText(f.camera).width + 30, 22);
  const stampW = ctx.measureText(f.stamp).width;
  ctx.fillRect(FRAME_W - stampW - 18, 8, stampW + 10, 22);
  ctx.fillStyle = "#e0453a";
  ctx.beginPath();
  ctx.arc(19, 19, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#f2f2ee";
  ctx.fillText(f.camera, 30, 12);
  ctx.fillText(f.stamp, FRAME_W - stampW - 13, 12);
}

const SPEED = 2;
const mmss = (seconds: number) => {
  // Times come from ISO strings, so allow for a hair of rounding before cutting to whole seconds.
  const s = Math.floor(seconds + 0.001);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** A synthetic checkout clip that plays on a canvas, opening on the moment the vendor flagged. */
function ClipPlayer({ clip, label }: { clip: ClipTruth; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const length = clip.end - clip.start;
  const [offset, setOffset] = useState(clip.event - clip.start);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (ctx) paintClip(ctx, clip, clip.start + offset);
  }, [clip, offset]);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = ((now - last) / 1000) * SPEED;
      last = now;
      let done = false;
      setOffset((o) => {
        const next = o + dt;
        if (next >= length) {
          done = true;
          return length;
        }
        return next;
      });
      if (done) setPlaying(false);
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, length]);

  const toggle = () => {
    if (!playing && offset >= length - 0.05) setOffset(0);
    setPlaying(!playing);
  };
  return (
    <div className="clip-player">
      <canvas ref={canvas} className="ev-image" width={FRAME_W} height={FRAME_H} role="img" aria-label={label} onClick={toggle} />
      <div className="clip-controls">
        <button type="button" className="clip-play" onClick={toggle} aria-label={playing ? "Pause the clip" : "Play the clip"}>
          {/* Drawn, not a text glyph, so it is centered alike everywhere and never shows as an emoji. */}
          <svg viewBox="0 0 12 12" aria-hidden="true">{playing ? <path d="M2 1h3v10H2zM7 1h3v10H7z" /> : <path d="M3 1l8 5-8 5z" />}</svg>
        </button>
        <input type="range" min={0} max={length} step={0.1} value={offset} aria-label="Position in the clip" onChange={(e) => (setPlaying(false), setOffset(Number(e.target.value)))} />
        <span className="clip-time">
          {mmss(offset)} / {mmss(length)}
        </span>
      </div>
    </div>
  );
}

export function EvidencePreview({ day, evidence, observation, onInspect, mediaFor }: { day: IndexedDay; evidence: OissRecord<EvidenceData>; observation?: OissRecord<ShelfObservationData>; onInspect?: (id: string) => void; mediaFor?: (uri: string) => string | undefined }) {
  const d = evidence.data;
  const still = d.mediaType.startsWith("image/");
  // Records the Explorer read come from no simulator, so nothing is drawn for them: only the record says what was kept.
  const simulated = day.files.origin !== "imported";
  // The store is simulated, so a still is drawn from the simulator's own shelf at the moment it was taken.
  const picture = useShelfPicture(day.files, simulated && still ? d.location.facing : undefined, secondsOf(day, d.window.end));
  // A clip is drawn from the simulator's own checkout over the clip's window.
  const clip = useCheckoutClip(day.files, simulated && !still ? alertIdOf(d.uri) : null, d.location.fixture, secondsOf(day, d.window.start), secondsOf(day, d.window.end));
  const kept = d.retainUntil ? new Date(d.retainUntil).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : undefined;
  const viewers = (d.accessRoles ?? []).map(humanize).join(" and ").toLowerCase();
  if (!simulated) {
    // The file itself, when it was loaded with the records; otherwise only what the record says about it.
    const media = mediaFor?.(d.uri);
    return (
      <figure className="evidence">
        {media && d.mediaType.startsWith("image/") && <img className="ev-image" src={media} alt={`Evidence ${evidence.id}: ${d.mediaType} at ${clockOf(day, d.window.end)}`} />}
        {media && d.mediaType.startsWith("video/") && <video className="ev-image" src={media} controls preload="metadata" aria-label={`Evidence ${evidence.id}: ${d.mediaType} from ${clockOf(day, d.window.start)}`} />}
        <figcaption>
          <span>
            {d.mediaType} from {clockOf(day, d.window.start)} to {clockOf(day, d.window.end)}, kept at <code>{d.uri}</code>
            {d.redaction ? `. ${humanize(d.redaction)}` : ""}
            {kept ? `, kept until ${kept}` : ""}
            {viewers ? `, viewable by ${viewers}` : ""}.
          </span>
          <span className="muted">{media ? "The file loaded with the records at this address." : "The file itself isn't part of the records: an Evidence record says where it is kept and who may see it. Load it with the records to see it here."}</span>
          {onInspect && (
            <button type="button" className="link" onClick={() => onInspect(evidence.id)}>
              Inspect Evidence {evidence.id}
            </button>
          )}
        </figcaption>
      </figure>
    );
  }
  if (d.mediaType.startsWith("video/")) {
    const seconds = (Date.parse(d.window.end) - Date.parse(d.window.start)) / 1000;
    return (
      <figure className="evidence">
        {clip ? <ClipPlayer clip={clip} label={`Synthetic checkout clip of ${checkoutName(d.location.fixture)}, the flagged items outlined in yellow`} /> : <ClipPlaceholder seed={evidence.id} seconds={seconds} self={d.location.fixture?.startsWith("sco-") ?? false} />}
        <figcaption>
          <span>
            {checkoutName(d.location.fixture)}, a {Math.round(seconds)}-second clip from {clockOf(day, d.window.start)}{clip ? ", flagged items outlined in yellow" : ""}. {humanize(d.redaction)}, kept until {kept}, viewable by {viewers}.
          </span>
          <span className="muted">{clip === undefined ? "Drawing the clip…" : clip ? "A synthetic clip, drawn from what really happened at the simulated checkout: the demo store has no cameras. The scanner lights green for each item it reads." : "A drawn placeholder: the synthetic store has no camera footage."}</span>
          {onInspect && (
            <button type="button" className="link" onClick={() => onInspect(evidence.id)}>
              Inspect Evidence {evidence.id}
            </button>
          )}
        </figcaption>
      </figure>
    );
  }
  const fill = observation?.data.fillLevel ?? (observation?.data.status === "out_of_stock" ? 0 : 0.15);
  return (
    <figure className="evidence">
      {picture ? <img className="ev-image" src={picture.url} width={640} height={360} alt={`Synthetic shelf camera frame of ${itemNameAt(day, d.location.facing)}, outlined in yellow`} /> : <Placeholder seed={evidence.id} fill={fill} status={observation?.data.status ?? "low_stock"} />}
      <figcaption>
        <span>
          {itemNameAt(day, d.location.facing)}, outlined in yellow, at {clockOf(day, d.window.end)}. {humanize(d.redaction)}, kept until {kept}, viewable by {viewers}.
        </span>
        <span className="muted">{picture === undefined ? "Drawing the frame…" : picture ? "A synthetic frame, drawn from what the simulated store really had on the shelf: the demo store has no cameras." : "A drawn placeholder: the synthetic store has no camera frames."}</span>
        {onInspect && (
          <button type="button" className="link" onClick={() => onInspect(evidence.id)}>
            Inspect Evidence {evidence.id}
          </button>
        )}
      </figcaption>
    </figure>
  );
}
