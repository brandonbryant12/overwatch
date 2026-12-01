/** The address and the told problem: pure functions, no browser. */
import test from "node:test";
import assert from "node:assert/strict";
import { parseRoute, type Route, routeHash, routeOf, stateOf } from "../src/route.ts";
import { afterText, conclusion, plainTitle, pullStanding, pullSteps, readable, releaseSentence, sinceLine, story, told } from "../src/story.ts";
import type { Incident, ItemDetail } from "../src/domain/Overwatch.ts";

test("every route survives its own address, names with slashes and spaces included", () => {
  const routes: ReadonlyArray<Route> = [
    { kind: "home" },
    { kind: "app", app: "shop" },
    { kind: "env", app: "shop", env: "production" },
    { kind: "source", id: "shop/production/pods" },
    { kind: "problem", id: "inc_1", investigation: null },
    { kind: "problem", id: "inc_1", investigation: "job 2/x" },
    { kind: "cause", id: "cause_1" },
    { kind: "member", id: "inc_1" },
  ];
  for (const r of routes) assert.deepEqual(parseRoute(routeHash(r)), r);
  for (const r of routes) {
    const s = stateOf(r);
    assert.deepEqual(routeOf(s.focus, s.app, s.investigation, s.member), r);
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

test("a problem's release is said as how soon after it began; only a release within a day is offered as a cause on a row", () => {
  assert.deepEqual([afterText(14 * 60_000), afterText(5 * 3_600_000), afterText(3 * 86_400_000), afterText(null)], ["14 min after", "5 h after", "3 days into", "after"]);
  assert.equal(sinceLine({ seq: 3, revision: "a1b2c3d4e5f6", afterMs: 14 * 60_000, pull: 408 }), "Began 14 min after release a1b2c3d (#408)");
  assert.equal(sinceLine({ seq: 3, revision: "a1b2c3d4e5f6", afterMs: 3 * 86_400_000, pull: 408 }), null);
  assert.equal(sinceLine(null), null);
  const started = { onsetMs: 0, afterMs: 3 * 86_400_000, current: false, release: { seq: 3, environment: "production", revision: "a1b2c3d4e5f6", previous: "9f8e7d6c5b4a", atMs: null, exact: true, state: "loaded", kind: "rollback", total: 2, reason: null, commits: [] } };
  assert.equal(releaseSentence(started, "production"), "It was first seen 3 days into release a1b2c3d. That is long enough after it that the release is a weaker suspect. A newer release has replaced it since. It was a rollback that took out 2 commits, so nothing in it is new code.");
});

test("a fix is told by how far it has got: opened, merged, released, and whether the problem stopped", () => {
  const pull = { url: "https://h/o/r/pull/9", number: 9, state: "merged", origin: "session" };
  assert.equal(pullStanding({ ...pull, state: "draft" }), "Fix #9 is a draft");
  assert.equal(pullStanding(pull), "Fix #9 is merged, not released yet");
  assert.equal(pullStanding({ ...pull, shipped: true }), "Fix #9 is live; watching whether it stops");
  assert.equal(pullStanding({ ...pull, shipped: true, outcome: "held" }), "Fix #9 shipped and it has not happened since");
  assert.equal(pullStanding({ ...pull, shipped: true, outcome: "recurred" }), "Fix #9 shipped, but it is still happening");
  assert.equal(pullStanding({ ...pull, state: "closed" }), "Pull request #9 was closed without merging");
  assert.deepEqual(pullSteps(pull).map((s) => [s.label, s.state]), [["Opened", "done"], ["Merged", "done"], ["Released", "now"], ["Stopped", "todo"]]);
  assert.deepEqual(pullSteps({ ...pull, shipped: { revision: "c4d5e6f7a8b9", environment: "production" }, outcome: "recurred" }).map((s) => [s.label, s.state]),
    [["Opened", "done"], ["Merged", "done"], ["Released in c4d5e6f", "done"], ["Still happening", "failed"]]);
  // What the service recorded of a fix reads as a story, with who did it.
  const moments = story(incident, { incident, history: [
    { atMs: 1, kind: "pull", data: { number: 9, state: "merged", title: "Restore the pool", url: pull.url } },
    { atMs: 2, kind: "shipped", data: { number: 9, revision: "c4d5e6f7a8b9", environment: "production" } },
    { atMs: 3, kind: "outcome", data: { number: 9, held: false } },
    { atMs: 4, kind: "raised", data: { on: true, by: "overwatch", reason: "The fix (#9) shipped in c4d5e6f, but it is still happening." } },
  ], findings: [], investigations: [], turns: [], corrections: [], fixable: false, fixes: [] } as ItemDetail);
  assert.deepEqual(moments.slice(1).map((x) => [x.who, x.text]), [
    ["system", "Pull request #9 (Restore the pool) was merged"],
    ["overwatch", "The fix (#9) reached production in release c4d5e6f"],
    ["overwatch", "It kept happening after the fix (#9) shipped"],
    ["overwatch", "Overwatch raised it to Needs you: The fix (#9) shipped in c4d5e6f, but it is still happening."]]);
});
