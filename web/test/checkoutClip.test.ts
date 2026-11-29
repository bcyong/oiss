import assert from "node:assert/strict";
import { test } from "node:test";
import { lossPreventionDay, runDay } from "@oiss/sim";
import { alertIdOf, clipFrame, clipTruth, clockWithSeconds, type ClipTruth } from "../src/checkoutClip.ts";
import type { EvidenceData } from "../src/oiss.ts";

const sim = runDay({ seed: 20261117, date: "2026-11-17" });
const lp = lossPreventionDay(sim.ground);
const seconds = (iso: string) => {
  const m = /T(\d\d):(\d\d):(\d\d)/.exec(iso)!;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
};
const clips = sim.records.evidence
  .map((r) => r.data as EvidenceData)
  .filter((d) => d.mediaType.startsWith("video/"))
  .map((d) => clipTruth(sim.ground, lp.alerts, lp.realByAlert, alertIdOf(d.uri)!, d.location.fixture!, seconds(d.window.start), seconds(d.window.end)));

const GREEN = "#3ee06b";
const beeps = (c: ClipTruth, t: number) => clipFrame(c, t).rects.some((r) => r.fill === GREEN);
const YELLOW = "#ffd400";

test("every checkout clip on the sample day is drawn from the simulated checkout", () => {
  assert.ok(clips.length >= 10, "the sample day has checkout clips");
  for (const c of clips) {
    assert.ok(c, "each clip finds its alert and its transaction");
    assert.equal(c.end - c.start, 20);
    assert.ok(c.units.some((u) => u.flagged), `${c.alert} flags at least one unit`);
    const f = clipFrame(c, c.event);
    assert.ok(f.rects.some((r) => r.fill === YELLOW), `${c.alert} outlines the flagged units`);
    assert.match(f.stamp, /^2026-11-17 \d{1,2}:\d\d:\d\d [AP]M$/);
    assert.equal(f.offset, 15);
  }
});

test("a clip shows what really happened: a real non-scan goes past dark, a false alert lights the scanner", () => {
  const real = clips.find((c) => c!.exception === "non_scan" && c!.real)!;
  const unit = real.units.find((u) => u.flagged)!;
  assert.equal(unit.passAt, real.event, "the flagged unit crosses the scanner at the vendor's moment");
  assert.equal(unit.scanned, false);
  assert.equal(beeps(real, real.event), false);

  const notReal = clips.find((c) => !c!.real)!;
  const scanned = notReal.units.find((u) => u.flagged)!;
  assert.equal(scanned.scanned, true);
  assert.equal(beeps(notReal, scanned.passAt!), true);
});

test("a real bottom-of-basket item stays on the cart's rack, and a switched ticket shows another item's sticker", () => {
  const basket = clips.find((c) => c!.exception === "bottom_of_basket" && c!.real);
  if (basket) {
    assert.ok(basket.cart);
    assert.ok(basket.units.filter((u) => u.flagged).every((u) => u.passAt === null && !u.scanned));
  }
  const ticket = clips.find((c) => c!.exception === "ticket_switching" && c!.real);
  if (ticket) {
    const u = ticket.units.find((x) => x.flagged)!;
    assert.ok(u.switchedTag && u.switchedTag !== u.gtin);
    assert.ok(u.scanned);
  }
});

test("clip helpers", () => {
  assert.equal(alertIdOf("mock-vendor-b/clips/MVB-20261117-00001.mp4"), "MVB-20261117-00001");
  assert.equal(alertIdOf("elsewhere/clip.mp4"), null);
  assert.equal(clockWithSeconds(0), "12:00:00 AM");
  assert.equal(clockWithSeconds(13 * 3600 + 5 * 60 + 9), "1:05:09 PM");
  assert.equal(clipTruth(sim.ground, lp.alerts, lp.realByAlert, "MVB-20261117-99999", "sco-01", 0, 20), null);
});
