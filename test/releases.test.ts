/**
 * Releases: what a rollout contained, which release a problem started after and which of its commits the evidence
 * points at, and a linked pull request followed to its merge, its release and whether the problem stopped. Git is a
 * real repository in the test's scratch; the host is a fake `gh` that answers from a file and records every call.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { clock } from "../src/clock.ts";
import { hostRead, outbound } from "../src/exec.ts";
import { act, inbox, rows } from "../src/inbox.ts";
import { pullNumber, pullsOf, rank, releaseContext, releases, startOf, tick } from "../src/releases.ts";
import { HOUR, inRig, MIN, T0 } from "./repo-rig.ts";

test("a pull request is read from a commit's subject: the host's merge commit or a squash's (#N)", () => {
  assert.equal(pullNumber("Merge pull request #41 from acme/fix-pool"), 41);
  assert.equal(pullNumber("fix(orders): restore the pool (#412)"), 412);
  assert.equal(pullNumber("fix(orders): see #412 for why"), null);
});

test("reading the host is a read; changing it is still an effect that needs an intent", () => {
  for (const args of [["pr", "view", "https://github.com/a/b/pull/1", "--json", "state"], ["pr", "list"], ["api", "repos/{owner}/{repo}/commits/abc/pulls"], ["pr", "diff", "1"]]) assert.equal(hostRead("gh", args), true, args.join(" "));
  for (const args of [["pr", "create"], ["pr", "merge", "1"], ["api", "-X", "POST", "repos/a/b/pulls"], ["api", "repos/a/b/issues", "-f", "title=x"], ["api", "--method=DELETE", "x"], ["repo", "delete", "a/b"]]) {
    assert.equal(hostRead("gh", args), false, args.join(" "));
    assert.equal(outbound("gh", args), "host");
  }
  assert.equal(hostRead("git", ["pr", "view"]), false);
});

test("suspects are the commits the evidence points at, with why; one commit alone is the suspect", () => {
  const commits = [
    { sha: "a", subject: "feat(shipping): EU carrier quote fallback", paths: ["src/shipping/eu.ts"] },
    { sha: "b", subject: "chore(config): tighten payments timeout", paths: ["config/payments.yaml"] },
    { sha: "c", subject: "docs: readme", paths: ["README.md"] },
  ];
  const found = rank(commits, "ERROR checkout: payments timeout after 300ms", "at loadConfig (config/payments.yaml:12)");
  assert.deepEqual(found.map((s) => s.sha), ["b"]);
  assert.match(found[0]!.why.join("; "), /changes config\/payments\.yaml, which the evidence names/);
  assert.match(found[0]!.why.join("; "), /is about .*payments/);
  assert.deepEqual(rank(commits, "ERROR ledger lag above 120s", ""), []);
  assert.deepEqual(rank([commits[2]!], "ERROR ledger lag above 120s", ""), [{ sha: "c", why: ["is the only commit in the release"] }]);
});

test("a release is its commits and their pull requests; a problem starts after the latest rollout before it", () =>
  inRig((rig) => Effect.gen(function* () {
    const base = rig.commit("chore(release): baseline", "README.md");
    const config = rig.commit("chore(config): tighten payments timeout (#412)", "config/payments.yaml");
    const banner = rig.commit("feat: seasonal banner", "src/banner.ts");
    rig.host({ commits: { [banner]: [{ number: 77, title: "Seasonal banner", html_url: "https://github.com/acme/shop/pull/77", state: "closed", merged_at: "2026-11-01T09:00:00Z", user: { login: "ada" }, merge_commit_sha: banner }] } });
    yield* rig.deploy("prod", base, T0 - 5 * HOUR);
    yield* rig.problem("inc_old", "prod", "WARN cache warm-up slow", T0 - 3 * HOUR);
    const seq = yield* rig.deploy("prod", banner, T0 - HOUR);
    yield* rig.problem("inc_pay", "prod", "ERROR checkout: payments timeout after 300ms", T0 - HOUR + 14 * MIN, ["at loadConfig (config/payments.yaml:12)"]);
    yield* tick;

    const { releases: list } = yield* releases("shop");
    assert.deepEqual(list.map((r) => [r.state, r.kind, r.total]), [["loaded", "forward", 2], ["first", null, 0]]);
    assert.deepEqual(list[0]!.commits.map((c) => [c.sha, c.pull?.number, c.pull?.state, c.author]), [[banner, 77, "merged", "Ada"], [config, 412, "unknown", "Ada"]]);
    assert.deepEqual(list[0]!.started.map((s) => s.id), ["inc_pay"]);
    // Only the commit whose subject named no pull request was asked of the host, once.
    assert.deepEqual(rig.asked(), [["api", `repos/{owner}/{repo}/commits/${banner}/pulls`]]);

    const start = (yield* startOf("inc_pay"))!;
    assert.equal(start.afterMs, 14 * MIN);
    assert.equal(start.release.seq, seq);
    assert.equal(start.current, true);
    assert.equal(start.release.commits[0]!.sha, config, "the suspect comes first");
    assert.match(start.release.commits[0]!.why.join("; "), /config\/payments\.yaml, which the evidence names/);
    assert.deepEqual(start.release.commits[1]!.why, []);
    // The revision already running when watching began is not a release: nothing is said to have started after it.
    assert.equal(yield* startOf("inc_old"), null);
    const row = (yield* rows).find((r) => r.id === "inc_pay")!;
    assert.deepEqual(row.since, { seq, revision: banner, afterMs: 14 * MIN, pull: 412 });
    const context = (yield* releaseContext("inc_pay")).join("\n");
    assert.match(context, /First seen 14 min after release/);
    assert.match(context, /tighten payments timeout \(#412\) by Ada; 1 file: config\/payments\.yaml \[suspect: /);

    // A second pass has nothing left to do, and asks the host nothing.
    yield* tick;
    assert.equal(rig.asked().length, 1);
  })));

test("a rollback lists what it took out and has no suspects; a commit that is not in the checkout waits, then is said", () =>
  inRig((rig) => Effect.gen(function* () {
    const base = rig.commit("chore(release): baseline", "README.md");
    const bad = rig.commit("feat: risky change", "src/risky.ts");
    yield* rig.deploy("prod", base, T0 - 9 * HOUR);
    yield* rig.deploy("prod", bad, T0 - 3 * HOUR);
    yield* rig.deploy("prod", base, T0 - 2 * HOUR);
    yield* rig.problem("inc_after", "prod", "ERROR risky thing failed", T0 - HOUR, ["src/risky.ts:4"]);
    yield* rig.deploy("prod", "f".repeat(40), T0 - 30 * MIN);
    yield* tick;
    const { releases: list } = yield* releases("shop");
    assert.deepEqual(list.map((r) => [r.state, r.kind]), [["waiting", null], ["loaded", "rollback"], ["loaded", "forward"], ["first", null]]);
    assert.match(list[0]!.reason!, /commit ffffffffffff is not in /);
    assert.deepEqual(list[1]!.commits.map((c) => c.sha), [bad]);
    assert.deepEqual((yield* startOf("inc_after"))!.release.commits.map((c) => c.why), [[]]);
    assert.match((yield* releaseContext("inc_after")).join("\n"), /It was a rollback that took out 1 commit:/);
    // Still missing a day after it rolled out: Overwatch stops trying and says why.
    clock.set(T0 + 25 * HOUR, 1e6 + 25 * HOUR);
    yield* tick;
    assert.equal((yield* releases("shop")).releases[0]!.state, "unreadable");
  }), { remote: false }));

test("a linked pull request is followed: merged, shipped in the release that contains it, then held or still happening", () =>
  inRig((rig) => Effect.gen(function* () {
    const url = "https://github.com/acme/shop/pull/9";
    const base = rig.commit("chore(release): baseline", "README.md");
    const broke = rig.commit("feat: pool of 5 (#8)", "config/database.json");
    yield* rig.deploy("prod", base, T0 - 9 * HOUR);
    yield* rig.deploy("prod", broke, T0 - 3 * HOUR);
    yield* rig.problem("inc_pool", "prod", "ERROR orders: pool exhausted", T0 - 2 * HOUR);
    yield* rig.problem("inc_twin", "prod", "ERROR orders: slow checkout", T0 - 2 * HOUR);
    for (const id of ["inc_pool", "inc_twin"]) yield* act(id, { action: "link", url: `${url}/`, title: "Restore the pool" }, null);
    yield* act("inc_pool", { action: "done" }, null);

    rig.host({ pulls: { [url]: { number: 9, title: "Restore the orders pool", url, state: "OPEN", isDraft: true, author: { login: "ada" }, headRefName: "fix/pool" } } });
    yield* tick;
    assert.deepEqual((yield* pullsOf("inc_pool")).map((p) => [p.number, p.title, p.state, p.origin, p.shipped, p.outcome]), [[9, "Restore the orders pool", "draft", "session", null, null]]);
    // Asked once, then not again until the wait has passed.
    yield* tick;
    assert.equal(rig.asked().filter((a) => a[0] === "pr").length, 1);

    const fix = rig.commit("fix: restore the pool (#9)", "config/database.json");
    rig.host({ pulls: { [url]: { number: 9, title: "Restore the orders pool", url, state: "MERGED", mergedAt: "2026-11-01T12:20:00Z", mergeCommit: { oid: fix }, author: { login: "ada" } } } });
    clock.set(T0 + 30 * MIN, 1e6 + 30 * MIN);
    yield* tick;
    assert.deepEqual((yield* pullsOf("inc_pool")).map((p) => [p.state, p.shipped]), [["merged", null]], "merged, but production does not run it yet");

    const shippedSeq = yield* rig.deploy("prod", fix, T0 + 40 * MIN);
    clock.set(T0 + 50 * MIN, 1e6 + 50 * MIN);
    yield* tick;
    assert.deepEqual((yield* pullsOf("inc_pool"))[0]!.shipped, { seq: shippedSeq, revision: fix, environment: "prod", atMs: T0 + 40 * MIN });
    assert.equal((yield* pullsOf("inc_pool"))[0]!.outcome, null, "too soon to say");

    // One problem goes on after the fix shipped; the other is not seen again for a day.
    yield* rig.store.tx((w) => w.run("UPDATE incidents SET last_ms = ?, count = count + 1 WHERE id = 'inc_pool'", T0 + 70 * MIN));
    clock.set(T0 + 80 * MIN, 1e6 + 80 * MIN);
    yield* tick;
    assert.equal((yield* pullsOf("inc_pool"))[0]!.outcome, "recurred");
    const pool = (yield* rows).find((r) => r.id === "inc_pool")!;
    assert.equal(pool.way, null, "it was Done; a fix that did not hold brings it back");
    assert.equal(pool.returned?.code, "unfixed");
    assert.match(pool.returned!.reason, /The fix \(#9\) shipped in [0-9a-f]{7}, but it is still happening\./);
    assert.ok((yield* inbox).groups.needsYou.includes("inc_pool"));
    assert.equal((yield* pullsOf("inc_twin"))[0]!.outcome, null);
    clock.set(T0 + 26 * HOUR, 1e6 + 26 * HOUR);
    yield* tick;
    assert.equal((yield* pullsOf("inc_twin"))[0]!.outcome, "held");
    const kinds = (yield* rig.store.all<{ kind: string }>("SELECT kind FROM events WHERE subject = 'inc_twin' AND kind IN ('linked', 'pull', 'shipped', 'outcome') ORDER BY seq")).map((e) => e.kind);
    assert.deepEqual(kinds, ["linked", "pull", "pull", "shipped", "outcome"]);
  })));

test("with github off, the host is never asked: pull requests come from subjects only and links are not followed", () =>
  inRig((rig) => Effect.gen(function* () {
    const base = rig.commit("chore(release): baseline", "README.md");
    const next = rig.commit("feat: seasonal banner", "src/banner.ts");
    yield* rig.deploy("prod", base, T0 - 5 * HOUR);
    yield* rig.deploy("prod", next, T0 - HOUR);
    yield* rig.problem("inc_x", "prod", "ERROR banner failed", T0 - 30 * MIN);
    yield* act("inc_x", { action: "link", url: "https://github.com/acme/shop/pull/3" }, null);
    yield* tick;
    assert.deepEqual(rig.asked(), []);
    assert.equal((yield* releases("shop")).releases[0]!.commits[0]!.pull, null);
    assert.equal((yield* pullsOf("inc_x"))[0]!.state, "unknown");
  }), { github: false }));
