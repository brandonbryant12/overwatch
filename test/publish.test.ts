/**
 * The owner's publication of a verified candidate, against a local bare remote and a fake `gh` (never a real host):
 * the action itself, and one property that a repeat never makes a second object on the host whatever fails.
 * The crash probes at each host step are in publish-probes.test.ts, so the two files run side by side.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import type { StoreShape } from "../src/store.ts";
import { change, type Fault, ID, keypress, oneOfEach, press, REAL_GIT, rig, run, withStore } from "./publish-rig.ts";

test("the action: one keypress pushes the verified commit and opens one draft against main in the resolved repository", async () => {
  const r = await rig();
  const f = await press(r);
  assert.equal(f.state, "published", f.reason ?? "");
  assert.equal(f.pr?.number, 1);
  assert.equal(f.action, null);
  oneOfEach(r);
  const pr = r.prs()[0]!;
  assert.deepEqual([pr.headRefName, pr.baseRefName, pr.isDraft], [`ow/fix/${ID}`, "main", true]);
  assert.match(pr.body, new RegExp(`overwatch-attempt: ${ID}`));
  const calls = readFileSync(join(r.host, "gh.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  for (const c of calls.filter((c) => c[0] === "pr")) assert.equal(c[c.indexOf("--repo") + 1], "local/remote");
  // A repeat after success changes nothing on the host.
  assert.equal((await press(r)).state, "published");
  oneOfEach(r);
});

test("the action: protection that is set or unknown stops before the push; nothing is on the host and the reason says so", async () => {
  for (const mode of ["protected", "unknown"] as const) {
    const r = await rig();
    r.faults([{ op: "protect", mode }]);
    const f = await press(r);
    assert.equal(f.state, "verified");
    assert.match(f.reason!, /Stopped at protection check: .*nothing was pushed.*On the host: nothing/);
    assert.deepEqual(r.branches(), [`refs/heads/main ${r.base}`]);
    assert.equal((await press(r)).state, "published"); // read positively again on the next keypress
    oneOfEach(r);
  }
});

test("the action: a base that moved stops it before anything is pushed and offers to derive again", async () => {
  const r = await rig();
  const work = join(r.root, "work");
  execFileSync(REAL_GIT, ["-C", work, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "--allow-empty", "-m", "someone merged"]);
  execFileSync(REAL_GIT, ["-C", work, "push", "-q", r.remote, "HEAD:refs/heads/main"]);
  const f = await press(r);
  assert.equal(f.state, "stale");
  assert.match(f.reason!, /main moved from .* Press f to derive again\. On the host: nothing\./);
  assert.equal(r.prs().length, 0);
  assert.equal(r.branches().some((b) => b.includes("ow/fix/")), false);
  assert.equal(f.action, null);
});

test("the action: refused before any host step when the item was decided since, put away, a gate fell or a newer rollout came", async () => {
  const cases: Array<[string, (s: StoreShape) => Effect.Effect<unknown, unknown>, RegExp]> = [
    ["put away", (s) => s.tx((w) => w.run("UPDATE incidents SET way = '{\"kind\":\"done\"}' WHERE id = 'inc_p'")), /put away/],
    ["gate", (s) => s.tx((w) => w.run("DELETE FROM meta")), /trial/],
    ["rollout", (s) => s.tx((w) => Effect.flatMap(w.event("seed", null, {}), (seq) => w.run("INSERT INTO deploys (seq, app, environment, revision, previous) VALUES (?, 'shop', 'prod', 'newer0', 'deployed0')", seq))), /newer deployment/],
  ];
  for (const [what, alter, why] of cases) {
    const r = await rig();
    await change(r.config.dataDir, alter);
    await assert.rejects(press(r), (e: Error) => why.test(e.message), what);
    assert.equal(existsSync(join(r.host, "gh.jsonl")), false, `${what}: the host was asked`);
  }
  const r = await rig();
  await assert.rejects(keypress(r.config, 99), /decided again/);
  await assert.rejects(keypress(r.config, null), /basisSeq/);
});

test("class: whatever fails at whichever step, a repeat never makes a second branch or pull request, and once the host answers it is published", async () => {
  const fault = fc.record({ op: fc.constantFrom("protect", "list", "create", "push"), mode: fc.constantFrom("before", "after") }) as fc.Arbitrary<Fault>;
  await fc.assert(
    fc.asyncProperty(fc.array(fault, { minLength: 2, maxLength: 5 }), async (faults) => {
      const r = await rig();
      r.faults(faults);
      let f;
      for (let i = 0; i < faults.length + 2; i++) {
        f = await press(r);
        oneOfEach(r);
        if (f.state === "published") break;
        assert.equal(f.state, "verified");
        assert.match(f.reason!, /^Stopped at .*On the host: .*Press P/);
      }
      assert.equal(f!.state, "published", `${JSON.stringify(faults)}: ${f!.reason}`);
      assert.equal(r.prs().length, 1);
      assert.equal(r.branches().filter((b) => b.includes("ow/fix/")).length, 1);
    }),
    // Each single crash is probed exactly below; a few random sequences cover the combinations.
    { numRuns: 5 },
  );
});

