import { scratch } from "./scratch.ts";
/**
 * A rig for everything that reads a checkout and the Git host: a real Git repository in the test's scratch, a fake
 * `gh` that answers from a file and records every call, a fake `kubectl` that prints what a file says, a database,
 * and a configuration with one app. Deployments and problems are written as the collector would have left them.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Effect } from "effect";
import { AppConfig, parseConfig } from "../src/config.ts";
import { clock } from "../src/clock.ts";
import { Store, type Clean, type StoreShape } from "../src/store.ts";
import { type PlatformServices, run, withConfig, withStore } from "./effect.ts";

const MIN = 60_000, HOUR = 60 * MIN, T0 = Date.UTC(2026, 10, 1, 12);

const FAKE_KUBECTL = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.OW_GH_FIXTURE, args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "kubectl.jsonl"), JSON.stringify(args) + "\\n");
process.stdout.write(fs.readFileSync(path.join(dir, "kubectl.out"), "utf8"));
`;

const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.OW_GH_FIXTURE, args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, "gh.jsonl"), JSON.stringify(args) + "\\n");
const host = JSON.parse(fs.readFileSync(path.join(dir, "host.json"), "utf8"));
if (args[0] === "api") console.log(JSON.stringify(host.commits[/commits\\/([0-9a-f]+)\\/pulls/.exec(args[1])[1]] ?? []));
else if (args[0] === "pr" && args[1] === "view" && host.pulls[args[2]]) console.log(JSON.stringify(host.pulls[args[2]]));
else process.exit(1);
`;

export interface Rig {
  readonly dataDir: string;
  readonly store: StoreShape;
  readonly repo: string;
  /** Commits a change of one file and returns its SHA. */
  readonly commit: (subject: string, file: string) => string;
  /** Records that an environment now runs `revision`, rolled out at `atMs` (no rollout time for the first one). */
  readonly deploy: (environment: string, revision: string, atMs: number) => Effect.Effect<number, never, Store>;
  /** A problem first seen at `firstMs`, with lines of evidence. */
  readonly problem: (id: string, environment: string, title: string, firstMs: number, lines?: ReadonlyArray<string>) => Effect.Effect<void, never, Store>;
  readonly host: (state: { commits?: Record<string, unknown>; pulls?: Record<string, unknown> }) => void;
  readonly asked: () => string[][];
}

export function inRig<A, E>(body: (rig: Rig) => Effect.Effect<A, E, Store | AppConfig | PlatformServices>, options: { remote?: boolean; github?: boolean; datadog?: string } = {}) {
  const dataDir = scratch("ow-releases-"), repo = join(dataDir, "repo"), bin = join(dataDir, "bin");
  mkdirSync(repo), mkdirSync(bin);
  writeFileSync(join(bin, "gh"), FAKE_GH), chmodSync(join(bin, "gh"), 0o755);
  writeFileSync(join(bin, "kubectl"), FAKE_KUBECTL), chmodSync(join(bin, "kubectl"), 0o755);
  writeFileSync(join(dataDir, "kubectl.out"), "");
  writeFileSync(join(dataDir, "host.json"), JSON.stringify({ commits: {}, pulls: {} }));
  process.env.OW_GH_FIXTURE = dataDir;
  if (!process.env.PATH!.startsWith(bin)) process.env.PATH = `${bin}:${process.env.PATH!.replace(/^[^:]*ow-releases-[^:]*:/, "")}`;
  let tick = 0;
  const git = (...args: string[]) => {
    const at = new Date(T0 - 10 * HOUR + tick++ * MIN).toISOString();
    const r = spawnSync("git", ["-C", repo, "-c", "user.name=Ada", "-c", "user.email=ada@example.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  if (options.remote !== false) git("remote", "add", "origin", "https://github.com/acme/shop.git");
  const config = parseConfig(
    { version: 2, dataDir, ...(options.github === false ? { github: false } : {}), apps: { shop: { checkout: repo, environments: { prod: { sources: { pods: { type: "kubernetes", context: "lab", namespace: "shop", selector: "app=shop" }, ...(options.datadog ? { dd: { type: "datadog", baseUrl: options.datadog, apiKey: "env:OW_TEST_DD", appKey: "env:OW_TEST_DD", query: "service:shop", readings: ["logs"] } } : {}) } } } } }, watchers: [{ app: "shop", environment: "prod", every: "1m" }] },
    join(dataDir, "c.json"),
  );
  return run(
    withStore(dataDir, (store) => {
      clock.set(T0, 1e6);
      const previous = new Map<string, string>();
      const rig: Rig = {
        store, repo, dataDir,
        commit(subject, file) {
          mkdirSync(join(repo, file, ".."), { recursive: true });
          writeFileSync(join(repo, file), `${subject}\n${tick}\n`);
          git("add", "-A"), git("commit", "-q", "-m", subject);
          return git("rev-parse", "HEAD");
        },
        deploy: (environment, revision, atMs) =>
          store.tx((w) => Effect.gen(function* () {
            const before = previous.get(environment) ?? null;
            const seq = yield* w.event("deploy", `shop/${environment}` as Clean, { revision });
            yield* w.run("INSERT INTO deploys (seq, app, environment, revision, previous) VALUES (?, 'shop', ?, ?, ?)", seq, environment as Clean, revision as Clean, before as Clean | null);
            if (before) yield* w.run("INSERT INTO rollouts (seq, after_ms, by_ms, exact) VALUES (?, ?, ?, 1)", seq, atMs, atMs);
            previous.set(environment, revision);
            return seq; })).pipe(Effect.orDie),
        problem: (id, environment, title, firstMs, lines = []) =>
          store.tx((w) => Effect.gen(function* () {
            const seq = yield* w.event("slice", `shop/${environment}/pods` as Clean, {});
            yield* w.run("INSERT INTO incidents (id, app, environment, source, title, severity, count, exact, first_ms, last_ms, seq, first_seq) VALUES (?, 'shop', ?, ?, ?, 'error', 1, 1, ?, ?, ?, ?)", id as Clean, environment as Clean, `shop/${environment}/pods` as Clean, title as Clean, firstMs, firstMs, seq, seq);
            for (const text of lines) yield* w.run("INSERT INTO lines (incident, source, at_ms, text) VALUES (?, 'pods', ?, ?)", id as Clean, firstMs, text as Clean); })).pipe(Effect.orDie),
        host: (state) => writeFileSync(join(dataDir, "host.json"), JSON.stringify({ commits: {}, pulls: {}, ...state })),
        asked: () => (existsSync(join(dataDir, "gh.jsonl")) ? readFileSync(join(dataDir, "gh.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : []),
      };
      return body(rig).pipe(withConfig(config));
    }),
  );
}
export { T0, MIN, HOUR };

