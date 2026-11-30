import { scratch } from "./scratch.ts";
/**
 * The rig for the owner's publication of a verified candidate: a local bare remote and a fake `gh` (never a real
 * host). Shared by publish.test.ts and publish-probes.test.ts, which run in separate processes (a keypress sets the
 * fake host on the process, so two rigs never share one).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Cause, Effect, Exit } from "effect";
import { loadConfig, type Config } from "../src/config.ts";
import { json, type Clean, type StoreShape } from "../src/store.ts";
import { Fixes } from "../src/fixes.ts";
import { keyed } from "../src/inbox.ts";
import { approvalKey, fixGateKey } from "../src/trial.ts";
import { errorText } from "../src/redact.ts";
import { run, withConfig, withStore } from "./effect.ts";

export const REAL_GIT = execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim();
export const ID = "fx_publishprobe000000000001";
export type Fault = { op: "protect" | "list" | "create" | "push"; mode: "before" | "after" | "kill" | "killbefore" | "unknown" | "protected" };

/** A fake host: `gh` keeps pull requests in prs.json and consumes faults.json; a `git` wrapper does the same for push. */
const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process");
const dir = process.env.OW_FAKE_HOST, args = process.argv.slice(2);
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) } catch { return d } };
fs.appendFileSync(path.join(dir, "gh.jsonl"), JSON.stringify(args) + "\\n");
const op = args[0] === "api" ? "protect" : args[1];
const faults = read("faults.json", []), i = faults.findIndex((f) => f.op === op), fault = i >= 0 ? faults.splice(i, 1)[0] : null;
fs.writeFileSync(path.join(dir, "faults.json"), JSON.stringify(faults));
const kill = () => process.kill(Number(process.env.OW_PUBLISHER_PID), "SIGKILL");
if (fault?.mode === "killbefore") { kill(); process.exit(1) }
if (fault?.mode === "before") { console.error("fault before " + op); process.exit(1) }
const opt = (n) => args[args.indexOf(n) + 1];
let out = "";
if (op === "protect") out = fault?.mode === "unknown" ? "<html>" : fault?.mode === "protected" ? '[{"type":"update"}]' : "[]";
else if (op === "list") out = JSON.stringify(read("prs.json", []).filter((p) => p.headRefName === opt("--head")));
else if (op === "create") {
  const prs = read("prs.json", []), n = prs.length + 1;
  prs.push({ number: n, url: "http://127.0.0.1/pull/" + n, state: "OPEN", isDraft: args.includes("--draft"), baseRefName: opt("--base"), headRefName: opt("--head"), body: fs.readFileSync(opt("--body-file"), "utf8") });
  fs.writeFileSync(path.join(dir, "prs.json"), JSON.stringify(prs));
  out = "http://127.0.0.1/pull/" + n;
}
if (fault?.mode === "kill") kill();
if (fault?.mode === "after") { console.error("fault after " + op); process.exit(1) }
console.log(out);
`;
const FAKE_GIT = (real: string) => `#!/usr/bin/env node
const fs = require("fs"), path = require("path"), { spawnSync } = require("child_process");
const dir = process.env.OW_FAKE_HOST, args = process.argv.slice(2);
const faults = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, "faults.json"), "utf8")) } catch { return [] } })();
const i = args.includes("push") ? faults.findIndex((f) => f.op === "push") : -1, fault = i >= 0 ? faults.splice(i, 1)[0] : null;
if (fault) fs.writeFileSync(path.join(dir, "faults.json"), JSON.stringify(faults));
const kill = () => process.kill(Number(process.env.OW_PUBLISHER_PID), "SIGKILL");
if (fault?.mode === "killbefore") { kill(); process.exit(1) }
if (fault?.mode === "before") { console.error("fault before push"); process.exit(1) }
const r = spawnSync(${JSON.stringify(real)}, args, { stdio: "inherit" });
if (fault?.mode === "kill") kill();
process.exit(fault?.mode === "after" ? 1 : r.status ?? 1);
`;

/** Changes the database with the service stopped: one transaction. */
export const change = (dir: string, body: (s: StoreShape) => Effect.Effect<unknown, unknown, never>) => run(withStore(dir, body));

export async function rig() {
  const root = scratch("ow-publish-"), bin = join(root, "bin"), host = join(root, "host"), remote = join(root, "remote.git"), checkout = join(root, "checkout"), work = join(root, "work");
  for (const d of [bin, host, work]) mkdirSync(d);
  writeFileSync(join(bin, "gh"), FAKE_GH), chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(bin, "git"), FAKE_GIT(REAL_GIT)), chmodSync(join(bin, "git"), 0o755);
  const git = (...a: string[]) => execFileSync(REAL_GIT, a, { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  git("init", "-q", "--bare", remote);
  git("-C", work, "init", "-q");
  writeFileSync(join(work, "settings.json"), '{"timeout":3}\n');
  git("-C", work, "add", "settings.json");
  git("-C", work, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "base");
  git("-C", work, "push", "-q", remote, "HEAD:refs/heads/main");
  const base = git("-C", work, "rev-parse", "HEAD");
  git("init", "-q", checkout);
  git("-C", checkout, "remote", "add", "origin", remote);
  const dataDir = join(root, "data"), file = join(root, "config.json");
  writeFileSync(file, JSON.stringify({
    version: 2, dataDir, opencode: { url: "http://127.0.0.1:9", model: "fixture/m" },
    apps: { shop: { checkout, fixes: { remote: "origin", base: "main", paths: ["settings.json"], verify: [["true"]] }, environments: { prod: { sources: { pods: { type: "kubernetes", context: "lab", namespace: "shop", selector: "app=shop" } } } } } },
    watchers: [{ app: "shop", environment: "prod", every: "1m" }],
  }));
  const config = await run(loadConfig(file));
  // The verified candidate in the private mirror: settings.json restored on top of the base.
  const mirror = join(dataDir, "fixes", "shop.git");
  mkdirSync(join(dataDir, "fixes"), { recursive: true });
  git("init", "-q", "--bare", mirror);
  git("-C", mirror, "fetch", "-q", remote, "main:refs/ow/base");
  const blob = execFileSync(REAL_GIT, ["-C", mirror, "hash-object", "-w", "--stdin"], { input: '{"timeout":30}\n', encoding: "utf8" }).trim();
  const tree = execFileSync(REAL_GIT, ["-C", mirror, "mktree"], { input: `100644 blob ${blob}\tsettings.json\n`, encoding: "utf8" }).trim();
  const head = execFileSync(REAL_GIT, ["-C", mirror, "commit-tree", tree, "-p", base, "-m", "Restore timeout"], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "o", GIT_AUTHOR_EMAIL: "o@localhost", GIT_COMMITTER_NAME: "o", GIT_COMMITTER_EMAIL: "o@localhost" } }).trim();
  await change(dataDir, (store) =>
    store.tx((w) =>
      Effect.gen(function* () {
        const seq = yield* w.event("seed", null, {});
        yield* w.run("INSERT INTO incidents (id, app, environment, source, title, severity, count, exact, first_ms, last_ms, seq, first_seq) VALUES ('inc_p', 'shop', 'prod', 'shop/prod/pods', 'ERROR checkout', 'error', 3, 1, 0, 0, ?, ?)", seq, seq);
        yield* w.run("INSERT INTO deploys (seq, app, environment, revision, previous) VALUES (?, 'shop', 'prod', 'deployed0', 'previous0')", seq);
        yield* w.run("INSERT INTO jobs (id, kind, subject, title, state, created_seq, result) VALUES ('job_p', 'investigation', 'inc_p', 'p', 'completed', ?, ?)", seq, json({ verdict: "real", observed: true, planned: 3, counts: { real: 3 }, challenge: { outcome: "upheld", reason: null }, readings: [] }));
        yield* w.run("INSERT INTO fixes (id, incident, job_id, app, environment, origin, state, previous, deployed, base, candidate, head, diff, seq, data) VALUES (?, 'inc_p', 'job_p', 'shop', 'prod', 'automatic', 'verified', 'previous0', 'deployed0', ?, ?, ?, 'diff', ?, ?)",
          ID as Clean, base as Clean, head as Clean, head as Clean, seq, json({ summary: "Restore timeout", paths: ["settings.json"], verification: [{ argv: ["true"], exitCode: 0, elapsedMs: 1, summary: "" }], repo: "local/remote" }));
        yield* w.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, 'on')", approvalKey(config) as Clean);
        yield* w.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, 'on')", fixGateKey(config, "shop") as Clean);
      }),
    ),
  );
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, OW_FAKE_HOST: host, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  return {
    root, file, config, base, head, host, remote, env,
    faults: (f: Fault[]) => writeFileSync(join(host, "faults.json"), JSON.stringify(f)),
    prs: () => (existsSync(join(host, "prs.json")) ? (JSON.parse(readFileSync(join(host, "prs.json"), "utf8")) as Array<{ headRefName: string; isDraft: boolean; baseRefName: string; body: string }>) : []),
    branches: () => git("--git-dir", remote, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter(Boolean),
  };
}

export type Rig = Awaited<ReturnType<typeof rig>>;
let n = 0;
const key = () => `rk_${(++n).toString(16).padStart(24, "0")}`;
/** One keypress against the attempt, with the basis given (or the item's current one), in this process. */
export const keypress = (config: Config, basis?: number | null) =>
  run(
    withStore(config.dataDir, (store) =>
      Effect.gen(function* () {
        const fixes = yield* Fixes;
        const shown = basis === undefined ? (yield* store.get<{ decided_seq: number }>("SELECT decided_seq FROM incidents WHERE id = 'inc_p'"))!.decided_seq : basis;
        const exit = yield* Effect.exit(Effect.flatMap(fixes.publication(ID, shown), (plan) => keyed(key(), plan)));
        // A refusal is thrown with its own message.
        if (Exit.isFailure(exit)) return yield* Effect.die(new Error(errorText(Cause.squash(exit.cause))));
        return exit.value.fix!;
      }).pipe(Effect.provide(Fixes.layer), withConfig(config)),
    ),
  );
/** One keypress, in this process, with the host's PATH; returns the attempt as the page then sees it. */
export async function press(r: Rig, config: Config = r.config) {
  const before = { PATH: process.env.PATH, OW_FAKE_HOST: process.env.OW_FAKE_HOST };
  Object.assign(process.env, { PATH: r.env.PATH, OW_FAKE_HOST: r.host, OW_PUBLISHER_PID: String(process.pid) });
  try {
    return await keypress(config);
  } finally {
    Object.assign(process.env, before);
  }
}
/** The host holds at most one branch for the attempt (exactly the verified commit), at most one pull request, and main is untouched. */
export function oneOfEach(r: Rig) {
  const branches = r.branches(), mine = branches.filter((b) => b.startsWith(`refs/heads/ow/fix/${ID} `));
  assert.ok(mine.length <= 1);
  for (const b of mine) assert.equal(b.split(" ")[1], r.head);
  assert.ok(branches.includes(`refs/heads/main ${r.base}`));
  assert.ok(r.prs().length <= 1, JSON.stringify(r.prs()));
}

export { run, withStore };
