/** The address and the told problem: pure functions, no browser. */
import test from "node:test";
import assert from "node:assert/strict";
import { parseRoute, type Route, routeHash, routeOf, stateOf } from "../src/route.ts";
import { conclusion, plainTitle, readable, story, told } from "../src/story.ts";
import type { Incident, ItemDetail } from "../src/domain/Overwatch.ts";

test("every route survives its own address, names with slashes and spaces included", () => {
  const routes: ReadonlyArray<Route> = [
    { kind: "home" },
    { kind: "app", app: "shop" },
    { kind: "env", app: "shop", env: "production" },
    { kind: "source", id: "shop/production/pods" },
    { kind: "problem", id: "inc_1", investigation: null },
    { kind: "problem", id: "inc_1", investigation: "job 2/x" },
  ];
  for (const r of routes) assert.deepEqual(parseRoute(routeHash(r)), r);
  for (const r of routes) {
    const s = stateOf(r);
    assert.deepEqual(routeOf(s.focus, s.app, s.investigation), r);
  }
});

test("an address the page does not know is home", () => {
  for (const hash of ["", "#", "#/", "#/nowhere", "#/apps", "#/problems/a/b", "#/apps/%E0%A4%A", "#/apps/a/b/c"]) assert.deepEqual(parseRoute(hash), { kind: "home" }, hash);
});

const incident: Incident = {
  id: "inc_1", title: "ERROR checkout: payments timeout after 300ms", count: 42, exact: true, severity: "error", app: "shop", environment: "production",
  active: true, firstSeq: 1, lastSeq: 2, firstMs: 0, lastMs: 60_000, spark: [],
};

test("a problem without a model's words reads as its log line without the level", () => {
  assert.equal(plainTitle("ERROR checkout: payments timeout"), "Checkout: payments timeout");
  assert.equal(plainTitle("[WARN] cache warm-up slow"), "Cache warm-up slow");
  assert.equal(plainTitle("ERROR <em>billing</em>"), "<em>billing</em>");
  const t = told(incident, null);
  assert.equal(t.written, false);
  assert.equal(t.headline, "Checkout: payments timeout after 300ms");
});

const detail = (over: Partial<ItemDetail> = {}): ItemDetail => ({
  incident, history: [], findings: [], investigations: [], turns: [], corrections: [], fixable: false, fixes: [], ...over,
});

test("the headline is the agreeing readers' words, never a dissenter's", () => {
  const d = detail({
    findings: [
      { id: "f1", verdict: "real", body: { title: "Payments time out since the release", summary: "Since a1b2c3d…", cause: "timeout cut" } },
      { id: "f2", verdict: "not_real", body: { title: "Provider was slow", cause: "provider" } },
    ],
    investigations: [{ jobId: "j1", state: "completed", result: { verdict: "real", planned: 2, counts: { real: 1, not_real: 1 }, readings: [{ slot: 1, verdict: "real", findingId: "f1" }, { slot: 2, verdict: "not_real", findingId: "f2" }] } }],
  });
  const t = told(incident, d);
  assert.equal(t.headline, "Payments time out since the release");
  assert.equal(t.written, true);
  assert.equal(t.summary, "Since a1b2c3d…");
});

test("a conclusion says what happened in words: votes, the challenge, and whether telemetry saw it", () => {
  const c = conclusion({ verdict: "real", planned: 3, counts: { real: 2, not_real: 1 }, challenge: { outcome: "upheld" }, observed: true, observations: 2, readings: [] });
  assert.equal(c.title, "Confirmed: this is a real problem");
  assert.match(c.how, /3 agents looked at it independently: 2 found it real, 1 found it not real\./);
  assert.match(c.how, /challenger then tried to disprove it and could not/);
  assert.match(c.how, /2 lines read from your logs/);
  assert.equal(conclusion({ verdict: "unsure", planned: 3, readings: [] }).title, "Not settled");
});

test("the timeline tells what was done in sentences and leaves bookkeeping out", () => {
  const d = detail({
    history: [
      { atMs: 1, kind: "incident", data: {} },
      { atMs: 2, kind: "seen", data: {} },
      { atMs: 3, kind: "investigation_queued", data: { job: "j1", origin: "automatic" } },
      { atMs: 4, kind: "adjudicated", data: { job: "j1", result: { verdict: "not_real", planned: 1, counts: { not_real: 1 }, readings: [] } } },
      { atMs: 5, kind: "asked", data: { text: "Explain this sample" } },
      { atMs: 6, kind: "action", data: { action: "later", way: { kind: "later", when: "worse" } } },
      { atMs: 7, kind: "intent", data: {} },
    ],
    investigations: [{ jobId: "j1", state: "completed", result: { verdict: "not_real", planned: 1, readings: [] } }],
  });
  const lines = story(incident, d, null).map((x) => x.text);
  assert.deepEqual(lines, [
    "First seen in production",
    "Overwatch started investigation 1",
    "Not a real problem. 1 agent looked at it independently: 1 found it not real.",
    "You asked: “Explain this sample”",
    "You put it off until it gets worse",
  ]);
});

test("a search excerpt shows its sentences, not stored JSON or evidence handles", () => {
  assert.equal(readable('{"statement":"Every timeout follows the deploy","pieces":[{"handle":"e_d0c4ab110000","source":"pods"}]}'), "Every timeout follows the deploy");
  assert.equal(readable('[{"statement":"The pool is too small for the order rate","pieces":[{"handle":"e_d0c0db…'), "The pool is too small for the order rate");
  assert.equal(readable("ERROR checkout timeout e_d0c4ab11… seen twice"), "ERROR checkout timeout seen twice");
});
