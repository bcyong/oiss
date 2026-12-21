import assert from "node:assert/strict";
import { test } from "node:test";
import { annotate, providerDown } from "../eval/outage.ts";

test("a 5xx from NVIDIA's models counts as an outage, not a wrong answer", () => {
  assert.equal(providerDown("The model provider answered 503."), true);
  assert.equal(providerDown("The vision model answered 502."), true);
  assert.equal(providerDown("The model provider answered 500."), true);
});

test("anything about the setup or the answer still counts against the run", () => {
  for (const m of [undefined, "", "The model provider turned the site's API key down.", "The model provider answered 400.", "The model provider no longer serves this site's model.", "The model took too long to answer.", "Couldn't reach the model.", "The safety check turned this question down.", "The vision model gave no answer."]) assert.equal(providerDown(m), false, String(m));
});

test("annotations escape what GitHub reads as their own syntax", () => {
  assert.equal(annotate("warning", "NVIDIA: down, again", "50%\nof frames"), "::warning title=NVIDIA%3A down%2C again::50%25%0Aof frames");
});
