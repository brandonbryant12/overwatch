/**
 * Before and after a release: an endpoint that got clearly slower, or began failing, in the half hour after a rollout
 * becomes a problem placed after that release. Datadog is a local fake that answers Spans Aggregate from a script.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Effect } from "effect";
import { clock } from "../src/clock.ts";
import type { SpanStat } from "../src/datadog.ts";
import { rows } from "../src/inbox.ts";
import { changeTitle, tick as latencyTick, worsened } from "../src/latency.ts";
import { releases, startOf, tick as releaseTick } from "../src/releases.ts";
import { HOUR, inRig, MIN, T0 } from "./repo-rig.ts";

const stat = (resource: string, count: number, p50Ms: number, p95Ms: number, errors = 0): SpanStat => ({ resource, count, p50Ms, p95Ms, errors });

test("worse means clearly worse: enough spans on both sides, half again as slow and 100 ms slower, or a doubled share of errors", () => {
  const before = [stat("POST /orders", 400, 90, 180, 2), stat("GET /health", 900, 2, 5), stat("GET /cart", 300, 40, 80, 1), stat("POST /pay", 12, 100, 200), stat("GET /search", 500, 100, 400)];
  const after = [stat("POST /orders", 200, 300, 640, 1), stat("GET /health", 450, 3, 9), stat("GET /cart", 150, 41, 82, 9), stat("POST /pay", 9, 900, 4000), stat("GET /search", 250, 110, 480), stat("GET /new", 100, 500, 900)];
  const found = worsened(before, after);
  assert.deepEqual(found.map((c) => [c.resource, c.kind]), [["GET /cart", "failing"], ["POST /orders", "slower"]]);
  // GET /health nearly doubled but by 4 ms; POST /pay has too few spans; GET /search is 20% slower; GET /new has no before.
  assert.equal(changeTitle(found[1]!, "a1b2c3d4e5f6a7b8"), "POST /orders is slower since release a1b2c3d4e5f6: p95 180 ms → 640 ms");
  assert.equal(changeTitle(found[0]!, "a1b2c3d4e5f6a7b8"), "GET /cart fails more since release a1b2c3d4e5f6: 0.3% → 6.0% of requests");
});

/** A Datadog whose Spans Aggregate answers what `answer` says for the window asked, and remembers the windows. */
function fakeAggregate(answer: (window: { from: number; to: number; errors: boolean }) => { status?: string; rows: ReadonlyArray<[resource: string, count: number, p50Ms?: number, p95Ms?: number]> }) {
  const asked: Array<{ from: number; to: number; errors: boolean }> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const filter = (JSON.parse(raw) as { data: { attributes: { filter: { from: string; to: string; query: string } } } }).data.attributes.filter;
      const window = { from: Date.parse(filter.from), to: Date.parse(filter.to), errors: filter.query.includes("status:error") };
      asked.push(window);
      const reply = answer(window);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ meta: { status: reply.status ?? "done" }, data: reply.rows.map(([resource, count, p50, p95]) => ({ type: "bucket", attributes: { by: { resource_name: resource }, compute: { c0: count, c1: (p50 ?? 0) * 1e6, c2: (p95 ?? 0) * 1e6 } } })) }));
    });
  });
  return new Promise<{ url: string; asked: typeof asked; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, asked, close: () => server.close() })));
}

test("half an hour after a release, a slower endpoint becomes a problem of that release; a day later it is looked at again", async () => {
  const rollout = T0 - HOUR;
  let now: "slow" | "recovered" = "slow";
  const dd = await fakeAggregate(({ to, errors }) => {
    if (errors) return { rows: [["POST /orders", 1]] };
    if (to <= rollout) return { rows: [["POST /orders", 400, 90, 180], ["GET /cart", 300, 40, 80]] };
    return { rows: [["POST /orders", 200, now === "slow" ? 300 : 95, now === "slow" ? 640 : 190], ["GET /cart", 150, 41, 82]] };
  });
  process.env.OW_TEST_DD = "key";
  try {
    await inRig((rig) => Effect.gen(function* () {
      const base = rig.commit("chore(release): baseline", "README.md");
      const orders = rig.commit("feat(orders): validate carts twice (#77)", "src/orders/create.ts");
      yield* rig.deploy("prod", base, T0 - 9 * HOUR);
      const seq = yield* rig.deploy("prod", orders, rollout);
      yield* latencyTick;
      yield* releaseTick;

      const made = (yield* rows).filter((r) => r.source === "shop/prod/dd");
      assert.deepEqual(made.map((r) => [r.title, r.severity, r.active, r.firstMs]), [[`POST /orders is slower since release ${orders.slice(0, 12)}: p95 180 ms → 640 ms`, "warn", true, rollout + 5 * MIN]]);
      // The hour before the rollout against the half hour after it, past the first five minutes; then the errors of each.
      assert.deepEqual(dd.asked.map((a) => [a.from - rollout, a.to - rollout, a.errors]), [[-HOUR, 0, false], [-HOUR, 0, true], [5 * MIN, 30 * MIN, false], [5 * MIN, 30 * MIN, true]]);
      const start = (yield* startOf(made[0]!.id))!;
      assert.deepEqual([start.release.seq, start.afterMs, start.release.compared?.state, start.release.worse.map((w) => [w.resource, w.beforeP95, w.afterP95])], [seq, 5 * MIN, "measured", [["POST /orders", 180, 640]]]);
      assert.match(start.release.commits[0]!.why.join("; "), /is about orders/, "the release's commit about orders is its suspect");
      assert.deepEqual((yield* releases("shop")).releases[0]!.started.map((s) => s.id), [made[0]!.id]);
      // Compared once: a second pass asks Datadog nothing.
      yield* latencyTick;
      assert.equal(dd.asked.length, 4);

      // A day later it is still slow: counted once more. A day after that it is back: it goes quiet.
      clock.set(T0 + 25 * HOUR, 1e6 + 25 * HOUR);
      yield* latencyTick;
      assert.deepEqual((yield* rows).filter((r) => r.id === made[0]!.id).map((r) => [r.count, r.active]), [[2, true]]);
      now = "recovered";
      clock.set(T0 + 50 * HOUR, 1e6 + 50 * HOUR);
      yield* latencyTick;
      assert.deepEqual((yield* rows).filter((r) => r.id === made[0]!.id).map((r) => [r.count, r.active]), [[2, false]]);
      assert.match((yield* rig.store.get<{ data: string }>("SELECT data FROM events WHERE kind = 'quieted' AND subject = ?", made[0]!.id))!.data, /back near what it was before the release \(p95 190 ms/);
    }), { remote: false, datadog: dd.url });
  } finally {
    dd.close();
  }});

test("an answer Datadog did not complete is not an answer: the comparison waits, then is said to be unknown", async () => {
  const dd = await fakeAggregate(() => ({ status: "timeout", rows: [["POST /orders", 400, 90, 180]] }));
  process.env.OW_TEST_DD = "key";
  try {
    await inRig((rig) => Effect.gen(function* () {
      const base = rig.commit("chore(release): baseline", "README.md");
      yield* rig.deploy("prod", base, T0 - 9 * HOUR);
      yield* rig.deploy("prod", rig.commit("feat: next", "src/next.ts"), T0 - HOUR);
      for (const minutes of [0, 11, 22]) {
        clock.set(T0 + minutes * MIN, 1e6 + minutes * MIN);
        yield* latencyTick;
      }
      yield* releaseTick;
      const [release] = (yield* releases("shop")).releases;
      assert.deepEqual([release!.compared, release!.worse], [{ state: "unknown", reason: "Datadog's reply was not a complete answer" }, []]);
      assert.equal((yield* rows).length, 0, "nothing is opened on a partial answer");
      assert.equal(dd.asked.length, 3, "asked three times, ten minutes apart, then no more");
      clock.set(T0 + 40 * MIN, 1e6 + 40 * MIN);
      yield* latencyTick;
      assert.equal(dd.asked.length, 3);
    }), { remote: false, datadog: dd.url });
  } finally {
    dd.close();
  }});
