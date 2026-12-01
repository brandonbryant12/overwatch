/**
 * Exploring, memory and shared causes: what an agent may look at beyond the evidence it was handed (the checkout at
 * any ref, a release's commits and diff, the cluster, Datadog), what the next investigation is told from before, and
 * how problems are tied together. Git is real; `gh`, `kubectl` and Datadog are local fakes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Effect } from "effect";
import { learn, queueInvestigation } from "../src/agents.ts";
import { causes, group, related, tick as causeTick } from "../src/causes.ts";
import { AppConfig } from "../src/config.ts";
import { clock } from "../src/clock.ts";
import { casesOf, note, notesOf, recall, remembered } from "../src/notes.ts";
import { tick as releaseTick } from "../src/releases.ts";
import { review } from "../src/review.ts";
import { act } from "../src/inbox.ts";
import { json, type Clean } from "../src/store.ts";
import { type Owner, Tools } from "../src/tools.ts";
import { HOUR, inRig, MIN, type Rig, T0 } from "./repo-rig.ts";

/** A Datadog that answers the four questions an agent can ask, and remembers what it was asked. */
function fakeDatadog() {
  const asked: Array<{ path: string; body: unknown }> = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const path = req.url!.split("?")[0]!, body = raw ? JSON.parse(raw) : null;
      asked.push({ path, body: body ?? req.url });
      const send = (value: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
      if (path === "/api/v1/query") return send({ series: [{ metric: "orders.pool.waiting", scope: "env:prod", unit: [{ name: "connection" }], pointlist: [[T0 - 2 * MIN, 1], [T0 - MIN, 9], [T0, 14]] }] });
      if (path === "/api/v2/logs/events/search") return send({ data: [{ id: "l1", attributes: { timestamp: new Date(T0 - MIN).toISOString(), status: "error", message: "pool exhausted" } }], meta: { status: "done" } });
      if (path === "/api/v2/spans/events/search") return send({ data: [{ id: "s1", attributes: { timestamp: new Date(T0 - MIN).toISOString(), service: "orders", resource_name: "POST /orders", duration: 640e6, trace_id: "t1", status: "ok" } }], meta: { status: "done" } });
      if (path === "/api/v2/spans/analytics/aggregate") {
        const errorsOnly = JSON.stringify(body).includes("status:error");
        return send({ data: [{ type: "bucket", attributes: { by: { resource_name: "POST /orders" }, compute: errorsOnly ? { c0: 3 } : { c0: 120, c1: 180e6, c2: 640e6 } } }], meta: { status: "done" } });
      }
      res.statusCode = 404, res.end("{}");
    });
  });
  return new Promise<{ url: string; asked: typeof asked; close: () => void }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, asked, close: () => server.close() })));
}

/** A release with two commits and two problems first seen after it, as the releases tests set one up. */
const released = (rig: Rig) => Effect.gen(function* () {
  const base = rig.commit("chore(release): baseline", "README.md");
  const config = rig.commit("chore(config): tighten payments timeout and orders pool (#408)", "config/payments.yaml");
  yield* rig.deploy("prod", base, T0 - 5 * HOUR);
  yield* rig.deploy("prod", config, T0 - HOUR);
  yield* rig.problem("inc_pay", "prod", "ERROR checkout: payments timeout after 300ms", T0 - HOUR + 14 * MIN, ["at loadConfig (config/payments.yaml:12)"]);
  yield* rig.problem("inc_pool", "prod", "ERROR orders: pool exhausted", T0 - HOUR + 16 * MIN, ["config/payments.yaml sets pool_size 5"]);
  yield* rig.problem("inc_other", "prod", "WARN ledger lag", T0 - 4 * HOUR);
  yield* releaseTick;
  return { base, config }; });

/** A run of an investigation of `subject`, with the context the agents module gives one, and how to call a tool as it. */
const asRun = (rig: Rig, subject: string, deployed: string) => Effect.gen(function* () {
  const tools = yield* Tools;
  yield* rig.store.tx((w) => Effect.gen(function* () {
    const seq = yield* w.event("job", null, {});
    yield* w.run("INSERT INTO jobs (id, kind, subject, title, state, reason, created_seq) VALUES ('job_1', 'investigation', ?, 't', 'running', NULL, ?)", subject as Clean, seq);
    yield* w.run("INSERT INTO runs (id, job_id, attempt, session_id, state, calls, code, started_ms, role) VALUES ('run_1', 'job_1', 1, 'ses_run', 'active', 0, ?, 0, 'investigator')", json({ expected: deployed, read: deployed, deployed: true })); }));
  tools.contexts.set("run_1", { telemetry: { pods: [{ at: T0, text: "Pool exhausted", origin: "telemetry" }] }, repo: rig.repo, deadline: clock.mono() + 10 * MIN, role: "investigator", app: "shop", environment: "prod", subject });
  type Delivered = { pieces: Array<{ handle: string; source: string; text: string }> };
  const call = (name: string, args: unknown = {}) => tools.call("ses_run", name, args) as Effect.Effect<Delivered, unknown>;
  const refused = (name: string, args: unknown = {}) => Effect.map(Effect.flip(tools.call("ses_run", name, args)), (e) => String((e as { message?: string }).message));
  const origin = (handle: string) => Effect.map(rig.store.get<{ origin: string }>("SELECT origin FROM origins WHERE handle = ?", handle), (o) => o?.origin);
  return { call, refused, origin }; });

const owner = { exists: () => Effect.succeed(true) } as unknown as Owner;

test("a run follows a lead: the release, its diff, another branch, the branches; all of it citable, none of it telemetry", () =>
  inRig((rig) => Effect.gen(function* () {
    const { config } = yield* released(rig);
    // Someone else's branch, which the deployed commit does not contain.
    spawnSync("git", ["-C", rig.repo, "checkout", "-q", "-b", "fix/pool"]);
    const theirs = rig.commit("fix: restore the pool", "config/payments.yaml");
    spawnSync("git", ["-C", rig.repo, "checkout", "-q", "main"]);
    const run = yield* asRun(rig, "inc_pay", config);

    const release = yield* run.call("ow_release");
    assert.match(release.pieces.map((p) => p.text).join("\n"), /First seen 14 min after release .*\n?.*tighten payments timeout and orders pool \(#408\).*\[suspect: changes config\/payments\.yaml, which the evidence names/s);
    assert.equal(yield* run.origin(release.pieces[0]!.handle), "history");

    const changed = yield* run.call("ow_diff");
    assert.match(changed.pieces[0]!.text, /config\/payments\.yaml/);
    assert.match(changed.pieces[1]!.text, /^diff --git a\/config\/payments\.yaml/);
    assert.equal(yield* run.origin(changed.pieces[1]!.handle), "code");

    const deployed = yield* run.call("ow_code_read", { path: "config/payments.yaml", from: 1, to: 1 });
    assert.match(deployed.pieces[0]!.text, /^config\/payments\.yaml:1-1\nchore\(config\)/);
    const branch = yield* run.call("ow_code_read", { path: "config/payments.yaml", from: 1, to: 1, ref: "fix/pool" });
    assert.match(branch.pieces[0]!.text, new RegExp(`^config/payments\\.yaml@${theirs.slice(0, 12)}:1-1\\nfix: restore the pool`), "a piece read at another commit says which");
    assert.match((yield* run.call("ow_history", { ref: "fix/pool" })).pieces[0]!.text, /fix: restore the pool/);
    assert.match(yield* run.refused("ow_code_read", { path: "README.md", from: 1, to: 1, ref: "no-such-branch" }), /there is no commit or branch no-such-branch/);
    assert.match(yield* run.refused("ow_code_read", { path: "README.md", from: 1, to: 1, ref: "--upload-pack=x" }), /ref is a commit SHA or a branch name/);

    assert.ok((yield* run.call("ow_repo", { action: "branches" })).pieces.some((p) => /^fix\/pool /.test(p.text)));
    // A run reads; a worktree is for the owner's own sessions, and another app is not its to read.
    assert.match(yield* run.refused("ow_repo", { action: "worktree", ref: "fix/pool" }), /for the owner's own sessions/);
    assert.match(yield* run.refused("ow_repo", { action: "branches", app: "other" }), /app must be shop/);
  }).pipe(Effect.provide(Tools.layer)), { remote: false }));

test("a run asks the cluster and Datadog; what they answer is telemetry of that run", async () => {
  const dd = await fakeDatadog();
  process.env.OW_TEST_DD = "key";
  try {
    await inRig((rig) => Effect.gen(function* () {
      const { config } = yield* released(rig);
      const run = yield* asRun(rig, "inc_pool", config);
      writeFileSync(join(rig.dataDir, "kubectl.out"), "NAME READY STATUS RESTARTS AGE\norders-7c9d 1/1 Running 4 3h\n");

      const pods = yield* run.call("ow_kube", { what: "pods" });
      assert.match(pods.pieces[0]!.text, /orders-7c9d 1\/1 Running 4 3h/);
      assert.equal(pods.pieces[0]!.source, "cluster:pods");
      assert.equal(yield* run.origin(pods.pieces[0]!.handle), "telemetry");
      const kubectl = readFileSync(join(rig.dataDir, "kubectl.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
      assert.deepEqual(kubectl, [["--context", "lab", "-n", "shop", "get", "pods", "-l", "app=shop"]], "only an allowlisted read reaches kubectl");
      assert.match(yield* run.refused("ow_kube", { what: "logs" }), /logs needs pod and container/);
      assert.match(yield* run.refused("ow_kube", { what: "logs", pod: "orders-7c9d; rm -rf /", container: "app" }), /not allowed|one pod name/);

      const latency = yield* run.call("ow_datadog", { kind: "latency", query: "service:orders", minutes: 30 });
      assert.match(latency.pieces[0]!.text, /POST \/orders: 120 spans, median 180 ms, p95 640 ms, 3 errors/);
      assert.equal(yield* run.origin(latency.pieces[0]!.handle), "telemetry");
      const asked = dd.asked.find((a) => a.path === "/api/v2/spans/analytics/aggregate")!.body as { data: { attributes: { filter: { from: string; to: string; query: string }; compute: Array<{ aggregation: string }> } } };
      assert.deepEqual([asked.data.attributes.filter.query, asked.data.attributes.filter.to, asked.data.attributes.filter.from], ["service:orders", new Date(T0).toISOString(), new Date(T0 - 30 * MIN).toISOString()]);
      assert.deepEqual(asked.data.attributes.compute.map((c) => c.aggregation), ["count", "median", "pc95"]);

      assert.match((yield* run.call("ow_datadog", { kind: "metric", query: "avg:orders.pool.waiting{*}" })).pieces[0]!.text, /orders\.pool\.waiting \{env:prod\} \(connection\).*3 points, min 1\.00, mean 8\.00, max 14\.00, last 14\.00/s);
      assert.match((yield* run.call("ow_datadog", { kind: "logs", query: "pool" })).pieces[0]!.text, /error pool exhausted$/);
      assert.match((yield* run.call("ow_datadog", { kind: "spans", query: "service:orders" })).pieces[0]!.text, /orders POST \/orders 640ms ok trace=t1$/);
      // Before and after a release: the same question with an earlier end.
      yield* run.call("ow_datadog", { kind: "latency", query: "service:orders", minutes: 30, until: T0 - HOUR });
      assert.ok(dd.asked.some((a) => JSON.stringify(a.body).includes(new Date(T0 - HOUR).toISOString())));
      assert.match(yield* run.refused("ow_datadog", { kind: "latency", query: "x", environment: "staging" }), /shop staging has no Datadog source; environments that do: prod/);
    }).pipe(Effect.provide(Tools.layer)), { remote: false, datadog: dd.url });
  } finally {
    dd.close();
  }});

test("the owner's sessions know where everything is and can open someone's branch as a worktree", () =>
  inRig((rig) => Effect.gen(function* () {
    const { config } = yield* released(rig);
    spawnSync("git", ["-C", rig.repo, "checkout", "-q", "-b", "fix/pool"]);
    const theirs = rig.commit("fix: restore the pool", "config/database.json");
    spawnSync("git", ["-C", rig.repo, "checkout", "-q", "main"]);
    const tools = yield* Tools;
    const call = <T>(name: string, args: unknown) => tools.call("ses_owner", name, args, owner) as Effect.Effect<T, unknown>;

    const where = yield* call<{ apps: Array<{ app: string; checkout: string; environments: Array<{ environment: string; revision: string | null; sources: Array<{ kind: string }> }> }> }>("ow_repo", { action: "places" });
    assert.deepEqual(where.apps.map((a) => [a.app, a.checkout, a.environments.map((e) => [e.environment, e.revision, e.sources.map((s) => s.kind)])]), [["shop", rig.repo, [["prod", config, ["kubernetes"]]]]]);

    const made = yield* call<{ path: string; sha: string; state: string }>("ow_repo", { action: "worktree", app: "shop", ref: "fix/pool" });
    assert.equal(made.sha, theirs);
    assert.equal(made.state, "created");
    assert.ok(made.path.startsWith(join(realpathSync(rig.dataDir), "worktrees", "shop")), "under the data directory, never in the owner's checkout");
    assert.ok(existsSync(join(made.path, "config/database.json")));
    assert.equal(spawnSync("git", ["-C", rig.repo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim(), "main", "the owner's checkout stays on its branch");
    // Asked for again after work was left in it: it is kept as it is, not moved under the session.
    writeFileSync(join(made.path, "scratch.txt"), "work in progress\n");
    assert.equal((yield* call<{ state: string }>("ow_repo", { action: "worktree", app: "shop", ref: "main", name: "fix/pool" })).state, "kept");
    assert.deepEqual((yield* call<{ worktrees: Array<{ path: string }> }>("ow_repo", { action: "worktrees", app: "shop" })).worktrees.map((w) => w.path), [made.path]);
    assert.match(String(((yield* Effect.flip(call("ow_repo", { action: "remove", app: "shop", name: "fix/pool" }))) as { message: string }).message), /git did not remove/);

    // A note and a named cause, from a session.
    yield* call("ow_note", { incident: "inc_pool", text: "The   pool size is set per environment in config/database.json." });
    assert.deepEqual((yield* notesOf("shop", "inc_pool")).map((n) => [n.origin, n.kind, n.text]), [["session", "lesson", "The pool size is set per environment in config/database.json."]]);
    const cause = yield* call<{ id: string }>("ow_group", { title: "Limits are tuned in one shared config file", summary: "Timeouts and pools change together.", kind: "design", incidents: ["inc_pay", "inc_other"] });
    assert.ok((yield* causes).some((c) => c.id === cause.id && c.kind === "design" && c.origin === "session" && c.members.length === 2));
    assert.match(String(((yield* Effect.flip(call("ow_group", { title: "x", incidents: ["inc_pay"] }))) as { message: string }).message), /at least two problem IDs/);
  }).pipe(Effect.provide(Tools.layer)), { remote: false }));

test("problems are tied together by what is stored: the same release and commit make one cause; half an hour apart is only near", () =>
  inRig((rig) => Effect.gen(function* () {
    yield* released(rig);
    assert.deepEqual((yield* related("inc_pay")).map((r) => [r.id, r.why]), [["inc_pool", `began after the same release (${(yield* rig.store.get<{ revision: string }>("SELECT revision FROM deploys ORDER BY seq DESC LIMIT 1"))!.revision.slice(0, 7)}), and the evidence of both points at the same commit`]]);
    assert.deepEqual(yield* related("inc_other"), []);
    yield* causeTick;
    const made = yield* causes;
    assert.deepEqual(made.map((c) => [c.kind, c.origin, [...c.members].sort(), c.open]), [["release", "overwatch", ["inc_pay", "inc_pool"], true]]);
    // A third problem joins the same cause when it qualifies; a second pass with nothing new writes nothing.
    yield* rig.problem("inc_third", "prod", "ERROR payments retry storm", T0 - 20 * MIN, ["config/payments.yaml retries"]);
    yield* releaseTick;
    yield* causeTick;
    assert.deepEqual((yield* causes)[0]!.members.length, 3);
    const before = yield* rig.store.seq;
    yield* causeTick;
    assert.equal(yield* rig.store.seq, before);
    // What a problem near it says to an agent, and what it says of the rest.
    const tools = yield* Tools;
    const lines = ((yield* tools.call("ses_owner", "ow_related", { id: "inc_pay" }, owner)) as { lines: string[] }).lines;
    assert.match(lines[0]!, /^inc_pool \(prod\) «ERROR orders: pool exhausted»: began after the same release/);
    assert.ok(lines.some((l) => /^inc_other .*nothing stored ties it to this one$/.test(l)));
  }).pipe(Effect.provide(Tools.layer)), { remote: false }));

test("what an investigation leaves is what the next one is told: lessons, shared causes, the owner's context, earlier cases", () =>
  inRig((rig) => Effect.gen(function* () {
    yield* released(rig);
    // An adjudicated investigation of the pool problem: two readings agreed it is real, one of them dissented on nothing.
    const finding = (id: string, run: string, verdict: string, body: object) => rig.store.tx((w) => Effect.gen(function* () {
      yield* w.run("INSERT INTO runs (id, job_id, attempt, session_id, state, calls, code, started_ms, role) VALUES (?, 'job_p', ?, ?, 'terminal', 1, '{}', 0, 'investigator')", run as Clean, Number(run.slice(-1)), `ses_${run}` as Clean);
      yield* w.run("INSERT INTO findings (id, run_id, verdict, claims, code, body) VALUES (?, ?, ?, '[]', '{}', ?)", id as Clean, run as Clean, verdict as Clean, json(body)); }));
    const result = { verdict: "real", observed: true, planned: 3, counts: { real: 2, not_real: 1, unsure: 0, missing: 0 }, readings: [{ slot: 1, verdict: "real", findingId: "f_1" }, { slot: 2, verdict: "real", findingId: "f_2" }, { slot: 3, verdict: "not_real", findingId: "f_3" }], seq: 0 };
    yield* rig.store.tx((w) => Effect.gen(function* () {
      const seq = yield* w.event("adjudicated", "inc_pool" as Clean, {});
      yield* w.run("INSERT INTO jobs (id, kind, subject, title, state, reason, created_seq, result) VALUES ('job_p', 'investigation', 'inc_pool', 't', 'completed', NULL, ?, ?)", seq, json({ ...result, seq })); }));
    yield* finding("f_1", "run_1", "real", { title: "Orders wait for a database connection", cause: "The release shrank the pool from 20 to 5", ruled_out: ["database latency"], lesson: "Check pool_size in config/database.json before blaming the database.", same_cause_as: ["inc_pay", "inc_other"], correlated: ["inc_pay"] });
    yield* finding("f_2", "run_2", "real", { cause: "pool_size changed", ruled_out: ["traffic"], lesson: "Check pool_size in config/database.json before blaming the database.", same_cause_as: ["inc_pay"], correlated: ["inc_pay"] });
    yield* finding("f_3", "run_3", "not_real", { cause: "a blip", lesson: "Ignore it.", same_cause_as: ["inc_other"], correlated: ["inc_other"] });
    yield* rig.store.tx((w) => learn(w, { id: "job_p", subject: "inc_pool", app: "shop", title: "ERROR orders: pool exhausted" }, ["f_1", "f_2"], "real"));

    // One lesson, said twice, is kept once; the dissenter's is not kept at all.
    assert.deepEqual((yield* notesOf("shop")).map((n) => [n.origin, n.incident, n.text]), [["agent", "inc_pool", "Check pool_size in config/database.json before blaming the database."]]);
    // Both agreeing readings named inc_pay; a problem that does not exist and the dissenter's choice are left out.
    const agent = (yield* causes).filter((c) => c.origin === "agent");
    assert.deepEqual(agent.map((c) => [c.title, c.summary, [...c.members].sort()]), [["Orders wait for a database connection", "The release shrank the pool from 20 to 5", ["inc_pay", "inc_pool"]]]);
    yield* rig.store.tx((w) => learn(w, { id: "job_p", subject: "inc_pool", app: "shop", title: "t" }, ["f_1", "f_2"], "real"));
    assert.equal((yield* causes).filter((c) => c.origin === "agent").length, 1, "found again, it is the same cause");

    const [past] = yield* casesOf("shop");
    assert.deepEqual([past!.incident, past!.verdict, past!.headline, past!.cause, past!.ruledOut], ["inc_pool", "real", "Orders wait for a database connection", "The release shrank the pool from 20 to 5", ["database latency", "traffic"]]);

    // The owner tells the agents something about another problem; the next investigation of it reads all three kinds.
    yield* note({ incident: "inc_pay", text: "We moved payment providers on Friday." }, "owner");
    const known = yield* remembered("shop", "inc_pay", "ERROR checkout: payments timeout after 300ms");
    assert.match(known.context.join("\n"), /from the owner: We moved payment providers on Friday\.$/);
    assert.match(known.lessons.join("\n"), /from an earlier investigation: Check pool_size/);
    assert.match(known.cases.join("\n"), /prod: «Orders wait for a database connection» was judged real; cause: The release shrank the pool from 20 to 5; ruled out: database latency, traffic; began after release [0-9a-f]{12}$/);
    assert.deepEqual((yield* remembered("shop", "inc_pool", "x")).cases, [], "a problem's own investigation is not an earlier case of it");
    assert.deepEqual((yield* recall("shop", "POOL_SIZE")).map((r) => r.kind), ["note"]);
    assert.match(String(((yield* Effect.flip(note({ text: "x" }, "owner"))) as { message: string }).message), /name a problem \(incident\) or an app/);
    // Named by a session, a cause of problems in two apps is refused: here, a problem that is not there.
    assert.match(String(((yield* Effect.flip(group({ title: "t", incidents: ["inc_pay", "inc_nowhere"] }, "session"))) as { message: string }).message), /no item inc_nowhere/);
  }), { remote: false }));

test("the review counts patterns across problems: what returns, files behind several, releases, fixes that did not hold", () =>
  inRig((rig) => Effect.gen(function* () {
    const { config } = yield* released(rig);
    // The pool problem came back twice this week, and its fix shipped without stopping it.
    yield* rig.store.tx((w) => Effect.gen(function* () {
      for (const n of [1, 2]) yield* w.event("returned", "inc_pool" as Clean, { code: "again", reason: `again ${n}` });
      const seq = yield* w.event("linked", "inc_pool" as Clean, {});
      yield* w.run("INSERT INTO pulls (url, app, number, title, state) VALUES ('https://host.test/acme/shop/pull/9', 'shop', 9, 'Restore the pool', 'merged')");
      yield* w.run("INSERT INTO links (incident, url, origin, seq, outcome) VALUES ('inc_pool', 'https://host.test/acme/shop/pull/9', 'session', ?, 'recurred')", seq); }));
    const r = yield* review;
    assert.deepEqual(r.recurring.map((x) => [x.id, x.returns]), [["inc_pool", 2]]);
    assert.deepEqual(r.files.map((f) => [f.path, [...f.problems].sort()]), [["config/payments.yaml", ["inc_pay", "inc_pool"]]]);
    assert.deepEqual(r.releases.map((x) => [x.revision, [...x.problems].sort()]), [[config, ["inc_pay", "inc_pool"]]]);
    assert.deepEqual(r.fixes.map((f) => [f.incident, f.number, f.state]), [["inc_pool", 9, "did_not_hold"]]);
    assert.deepEqual(r.slower, []);
    // Put away, a problem that kept coming back is no longer something to improve now.
    yield* act("inc_pool", { action: "done" }, null);
    assert.deepEqual((yield* review).recurring, []);
  }), { remote: false }));

test("a correlation filing cites the candidate observation and local telemetry together", () =>
  inRig((rig) => Effect.gen(function* () {
    const { config } = yield* released(rig);
    const { call, refused } = yield* asRun(rig, "inc_pool", config);
    const local = (yield* call("ow_telemetry", { source: "pods" })).pieces[0]!;
    const candidate = (yield* call("ow_related", { id: "inc_pay" })).pieces[0]!;
    const body = { verdict: "real", cause: "Both sites wait on the pool", same_cause_as: ["inc_pay"], ruled_out: [], not_checked: [], next_check: "capacity",
      impact: "requests wait", affected: [], since: null, status: "investigated" };
    const claim = (evidence: string[]) => ({ ...body, claims: [{ statement: body.cause, evidence }] });
    assert.match(yield* refused("ow_finding", claim([local.handle])), /cite its ow_related/);
    assert.match(yield* refused("ow_finding", claim([candidate.handle])), /own telemetry/);
    writeFileSync(join(rig.dataDir, "kubectl.out"), "NAME READY STATUS\nother 1/1 Running\n");
    const live = (yield* call("ow_kube", { what: "pods" })).pieces[0]!;
    assert.match(yield* refused("ow_finding", claim([candidate.handle, live.handle])), /own telemetry/);
    yield* call("ow_finding", claim([local.handle, candidate.handle]));
    const row = yield* rig.store.get<{ body: string }>("SELECT body FROM findings WHERE run_id = 'run_1'");
    assert.deepEqual(JSON.parse(row!.body).correlated, ["inc_pay"]);
  }).pipe(Effect.provide(Tools.layer)), { remote: false }));

test("an automatic group keeps the eligible environment's revision and the largest reader requirement", () =>
  inRig((rig) => Effect.gen(function* () {
    yield* rig.problem("inc_staging", "stage", "payments", T0);
    yield* rig.problem("inc_production", "prod", "payments", T0);
    yield* rig.deploy("stage", "staging-revision", T0);
    yield* rig.deploy("prod", "production-revision", T0);
    yield* group({ title: "Payments", incidents: ["inc_staging", "inc_production"] }, "owner");
    const config = yield* AppConfig;
    const policy: typeof config = { ...config, envPolicies: { ...config.envPolicies, "shop/stage": { investigate: false, readings: 1 }, "shop/prod": { investigate: true, readings: 3 } } };
    const job = yield* rig.store.tx((w) => queueInvestigation(w, "inc_production", "automatic")).pipe(Effect.provideService(AppConfig, policy));
    const row = yield* rig.store.get<{ subject: string; inputs: string }>("SELECT subject, inputs FROM jobs WHERE id = ?", job);
    const frozen = JSON.parse(row!.inputs);
    assert.equal(row!.subject, "inc_staging");
    assert.equal(frozen.group.reference, "inc_production");
    assert.equal(frozen.revision, "production-revision");
    assert.equal(frozen.planned, 3);
    assert.ok(frozen.group.description.some((line: string) => line.includes("staging-revision")));
  }), { remote: false }));
