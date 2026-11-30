/**
 * Exploring: what an agent may look at beyond the evidence it was handed, so it can follow a lead the way an
 * engineer would. Everything here reads, with one exception that changes nothing the owner works in:
 *
 * - the checkout at any commit or branch (a diff between two of them, the remote's branches), fetching first when a
 *   name is not there yet;
 * - a worktree of a branch (someone else's, say) in its own folder under the data directory, for an OpenCode session
 *   to open; the owner's checkout and its checked-out branch are never touched;
 * - the cluster, through the same allowlist as collection (tables of pods, workloads and events, usage, recent logs);
 * - Datadog, through the environment's configured keys: any metric, log or span query, and per-endpoint latency.
 *
 * Each function returns text for a person or a model to read. Nothing here counts occurrences, decides a verdict or
 * reaches the Git host; a refusal says what would be accepted.
 */
import { Effect, FileSystem, Path } from "effect";
import { AppConfig, type Source } from "./config.ts";
import { clock } from "./clock.ts";
import * as datadog from "./datadog.ts";
import { Refusal } from "./errors.ts";
import { checkKubectl, kubectl, streamLogs, type Target } from "./kube.ts";
import { clean, errorText } from "./redact.ts";
import { fetchRemotes, git, refName } from "./repo.ts";
import { type Clean, Store, sql } from "./store.ts";

const refuse = (message: string) => new Refusal({ message });
const MINUTE = 60_000;

// ---------------------------------------------------------------- the checkout

/** A commit SHA or a branch name as the commit it names, fetching once when the checkout does not have it yet. */
export const resolveRef = Effect.fnUntraced(function* (checkout: string, ref: string) {
  if (!refName(ref)) return yield* refuse("ref is a commit SHA or a branch name");
  const parse = (name: string) => Effect.map(git(checkout, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`], 10_000), (r) => (r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null));
  const local = (yield* parse(ref)) ?? (yield* parse(`origin/${ref}`));
  if (local) return local;
  yield* fetchRemotes(checkout, true);
  return (yield* parse(ref)) ?? (yield* parse(`origin/${ref}`)) ?? (yield* refuse(`there is no commit or branch ${ref} in ${checkout}, also after fetching`)); });

/** What changed between two commits: a summary of files first, then each file's changes as its own piece (at most twelve). */
export const diff = Effect.fnUntraced(function* (checkout: string, from: string, to: string, path: string | null) {
  const range = [from, to, ...(path ? ["--", path] : [])];
  const stat = yield* git(checkout, ["diff", "--stat=120", "--no-color", ...range]);
  if (stat.code !== 0) return yield* refuse(`git could not compare ${from.slice(0, 12)} with ${to.slice(0, 12)}`);
  if (!stat.stdout.trim()) return [`No difference between ${from.slice(0, 12)} and ${to.slice(0, 12)}${path ? ` in ${path}` : ""}.`];
  const patch = yield* git(checkout, ["diff", "--no-color", "--unified=3", ...range]);
  const files = patch.stdout.split(/^(?=diff --git )/m).filter((chunk) => chunk.trim());
  return [`Changed from ${from.slice(0, 12)} to ${to.slice(0, 12)}:\n${stat.stdout.trimEnd()}`, ...files.slice(0, 12), ...(files.length > 12 ? [`${files.length - 12} more files changed; name a path to read one.`] : [])]; });

/** The branches the checkout knows (its own and the remote's), most recently committed first. */
export const branches = Effect.fnUntraced(function* (checkout: string) {
  const r = yield* git(checkout, ["for-each-ref", "--sort=-committerdate", "--count=40", "--format=%(refname:short)%09%(objectname:short=12)%09%(committerdate:iso-strict)%09%(authorname)%09%(subject)", "refs/remotes", "refs/heads"]);
  return r.stdout.split("\n").filter((line) => line && !line.startsWith("origin/HEAD")).map((line) => {
    const [name = "", sha = "", date = "", author = "", subject = ""] = line.split("\t");
    return `${name} ${sha} ${date} ${clean(author, 60)}: ${clean(subject, 160)}`;
  }); });

const slug = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "worktree";

/** The folder Overwatch keeps an app's worktrees in, as Git names it (links resolved), so listed worktrees can be matched to it. */
const worktreeRoot = Effect.fnUntraced(function* (app: string) {
  const path = yield* Path.Path, fs = yield* FileSystem.FileSystem, config = yield* AppConfig;
  const data = yield* fs.realPath(config.dataDir).pipe(Effect.orElseSucceed(() => config.dataDir));
  return path.join(data, "worktrees", slug(app)); });

/**
 * A worktree of a commit or branch, in its own folder under the data directory, with HEAD detached at that commit.
 * One that exists and has no uncommitted work is moved to the commit asked for; one with work in it is left as it is.
 */
export const worktree = Effect.fnUntraced(function* (app: string, ref: string, name: string | null) {
  const config = yield* AppConfig, fs = yield* FileSystem.FileSystem, path = yield* Path.Path, store = yield* Store;
  const checkout = config.apps[app]?.checkout;
  if (!checkout) return yield* refuse(`unknown app ${clean(app, 60)}; apps: ${Object.keys(config.apps).join(", ")}`);
  yield* fetchRemotes(checkout, true);
  const sha = yield* resolveRef(checkout, ref);
  const root = yield* worktreeRoot(app), dir = path.join(root, slug(name ?? ref));
  let state: "created" | "moved" | "kept" = "created";
  if (yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false))) {
    const dirty = (yield* git(dir, ["status", "--porcelain"], 20_000)).stdout.trim().length > 0;
    state = dirty ? "kept" : "moved";
    if (!dirty && (yield* git(dir, ["checkout", "--quiet", "--detach", sha])).code !== 0) return yield* refuse(`git could not move ${dir} to ${sha.slice(0, 12)}`);
  } else {
    yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 }).pipe(Effect.orDie);
    const made = yield* git(checkout, ["worktree", "add", "--quiet", "--detach", dir, sha], 120_000);
    if (made.code !== 0) return yield* refuse(`git could not make the worktree: ${errorText(made.stderr.trim(), 200)}`);
  }
  yield* store.tx((w) => w.event("worktree", `app:${app}` as Clean, { ref: clean(ref, 200), sha, path: dir, state }));
  return { path: dir, ref, sha, state, note: state === "kept" ? "it has uncommitted work, so it was left where it is" : "HEAD is detached at that commit; make a branch there to commit (git switch -c <name>)" }; });

/** The worktrees Overwatch made for an app. */
export const worktrees = Effect.fnUntraced(function* (app: string) {
  const config = yield* AppConfig, checkout = config.apps[app]?.checkout;
  if (!checkout) return [];
  const root = yield* worktreeRoot(app);
  const listed = yield* git(checkout, ["worktree", "list", "--porcelain"], 20_000);
  return listed.stdout.split("\n\n").flatMap((entry) => {
    const dir = /^worktree (.+)$/m.exec(entry)?.[1], head = /^HEAD (.+)$/m.exec(entry)?.[1];
    return dir && dir.startsWith(`${root}/`) ? [{ path: dir, sha: head ?? null }] : [];
  }); });

/** Removes a worktree Overwatch made. Git refuses when it holds uncommitted work, and that refusal is passed on. */
export const removeWorktree = Effect.fnUntraced(function* (app: string, name: string) {
  const config = yield* AppConfig, path = yield* Path.Path, store = yield* Store, checkout = config.apps[app]?.checkout;
  if (!checkout) return yield* refuse(`unknown app ${clean(app, 60)}`);
  const dir = path.join(yield* worktreeRoot(app), slug(name));
  const r = yield* git(checkout, ["worktree", "remove", dir], 60_000);
  if (r.code !== 0) return yield* refuse(`git did not remove ${dir}: ${errorText(r.stderr.trim(), 200)}`);
  yield* store.tx((w) => w.event("worktree", `app:${app}` as Clean, { path: dir, state: "removed" }));
  return { path: dir, removed: true }; });

/** Every watched app: where its code is, what each environment runs and is read from, and the worktrees made for it. */
export const places = Effect.gen(function* () {
  const config = yield* AppConfig;
  const running = new Map((yield* sql.all<{ place: string; revision: string }>(
    "SELECT d.app || '/' || d.environment AS place, d.revision FROM deploys d WHERE d.seq = (SELECT max(seq) FROM deploys WHERE app = d.app AND environment = d.environment)")).map((d) => [d.place, d.revision]));
  const out = [];
  for (const [app, a] of Object.entries(config.apps))
    out.push({
      app, checkout: a.checkout, worktrees: yield* worktrees(app),
      environments: config.watchers.filter((w) => w.app === app).map((w) => ({
        environment: w.environment, revision: running.get(`${app}/${w.environment}`) ?? null,
        sources: w.sources.map((s) => ({ id: s.id, kind: s.kind, ...(s.kind === "kubernetes" ? { context: s.context, namespace: s.namespace, selector: s.selector } : { query: s.query }) })),
        databases: config.databases.filter((d) => d.app === app && d.environment === w.environment).map((d) => d.name) })) });
  return out; });

// ---------------------------------------------------------------- the cluster

export const KUBE = ["pods", "deployments", "replicasets", "statefulsets", "events", "usage", "logs"] as const;
export interface KubeAsk { readonly what: (typeof KUBE)[number]; readonly pod?: string | undefined; readonly container?: string | undefined; readonly previous?: boolean | undefined; readonly minutes?: number | undefined }

/** One read of an environment's cluster, as text: a table as kubectl prints it, or the last lines of a pod's log. */
export const kube = Effect.fnUntraced(function* (source: Source, ask: KubeAsk) {
  const target: Target = { context: source.context!, namespace: source.namespace! };
  if (ask.what === "logs") {
    if (!ask.pod || !ask.container) return yield* refuse("logs needs pod and container (read pods first for their names)");
    const since = new Date(clock.now() - Math.min(Math.max(1, ask.minutes ?? 30), 24 * 60) * MINUTE).toISOString().replace(/\.\d+Z$/, "Z");
    const args = [ask.pod, "-c", ask.container, "--timestamps", `--since-time=${since}`, ...(ask.previous ? ["--previous"] : [])];
    yield* Effect.try({ try: () => checkKubectl("logs", args), catch: (e) => refuse(errorText(e, 200)) });
    const lines: string[] = [];
    const read = yield* streamLogs(target, ask.pod, ask.container, since, ask.previous === true, 512 * 1024, (stamp, text) => Effect.sync(() => { lines.push(`${stamp} ${text}`); if (lines.length > 400) lines.shift(); }));
    if (read.code !== 0 && !lines.length) return yield* refuse(`kubectl logs did not answer: ${errorText(read.stderr.trim(), 200) || `exit ${read.code}`}`);
    return lines.length ? [lines.slice(-200).join("\n")] : [`No lines from ${ask.pod}/${ask.container} in the last ${ask.minutes ?? 30} minutes.`];
  }
  const args = ask.what === "usage" ? ["pod", "-l", source.selector!, "--containers"] : ask.what === "events" ? ["events"] : [ask.what, "-l", source.selector!];
  const r = yield* kubectl(target, ask.what === "usage" ? "top" : "get", args);
  if (r.code !== 0) return yield* refuse(`kubectl did not answer: ${errorText(r.stderr.trim(), 200) || `exit ${r.code}`}`);
  // Events have no selector: the newest of the namespace are the useful end of the table.
  const rows = r.stdout.trimEnd().split("\n");
  return [rows.length > 120 ? [rows[0], ...rows.slice(-119)].join("\n") : rows.join("\n") || `No ${ask.what}.`]; });

// ---------------------------------------------------------------- Datadog

export const DATADOG = ["metric", "logs", "spans", "latency"] as const;
export interface DatadogAsk { readonly kind: (typeof DATADOG)[number]; readonly query: string; readonly minutes?: number | undefined; readonly until?: number | undefined }

const fixed = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(0) : Math.abs(n) >= 1 ? n.toFixed(2) : n.toPrecision(3));

/**
 * One question to Datadog over a window (the last `minutes`, ending at `until` or now), as lines of text: a metric's
 * series summarised, the newest logs or spans of a query, or each endpoint's count, median and 95th percentile.
 */
export const askDatadog = Effect.fnUntraced(function* (source: Source, ask: DatadogAsk) {
  if (!ask.query.trim() || ask.query.length > 1000) return yield* refuse("query is a Datadog query of at most 1,000 characters");
  const to = Math.min(ask.until ?? clock.now(), clock.now()), from = to - Math.min(Math.max(1, ask.minutes ?? 60), 7 * 24 * 60) * MINUTE;
  const window = `${new Date(from).toISOString()} to ${new Date(to).toISOString()}`;
  const whole = <A>(work: Effect.Effect<A | null, datadog.HttpFailure, datadog.Requirements>) =>
    work.pipe(Effect.catchTag("HttpFailure", (e) => Effect.fail(refuse(`Datadog did not answer: ${errorText(e.message, 200)}`))), Effect.flatMap((a) => (a === null ? Effect.fail(refuse("Datadog's reply was not a complete answer")) : Effect.succeed(a))));
  if (ask.kind === "metric") {
    const series = yield* whole(datadog.askMetric(source, ask.query, from, to));
    if (!series.length) return [`${ask.query} has no points from ${window}.`];
    return series.map((s) => `${s.name}${s.scope ? ` {${s.scope}}` : ""}${s.unit ? ` (${s.unit})` : ""}, ${window}: ${s.points} points, min ${fixed(s.min)}, mean ${fixed(s.avg)}, max ${fixed(s.max)}, last ${fixed(s.last)} at ${new Date(s.lastAt).toISOString()}\n${s.samples.map(([at, v]) => `${new Date(at).toISOString()} ${fixed(v)}`).join("\n")}`);
  }
  if (ask.kind === "logs") {
    const logs = yield* whole(datadog.askLogs(source, ask.query, from, to));
    return logs.length ? logs.reverse().map((l) => `${l.at === null ? "" : new Date(l.at).toISOString()} ${l.status} ${l.message}`.trim()) : [`No logs match ${ask.query} from ${window}.`];
  }
  if (ask.kind === "spans") {
    const spans = yield* whole(datadog.askSpans(source, ask.query, from, to));
    return spans.length ? spans.reverse().map((s) => `${s.at === null ? "" : new Date(s.at).toISOString()} ${s.service} ${s.resource} ${s.durationMs ?? "?"}ms ${s.status}${s.traceId ? ` trace=${s.traceId}` : ""}`.trim()) : [`No spans match ${ask.query} from ${window}.`];
  }
  const stats = yield* whole(datadog.spanStats(source, ask.query, from, to));
  return stats.length
    ? [`Per resource, ${window} (busiest first):\n${stats.map((s) => `${s.resource}: ${s.count} spans, median ${s.p50Ms ?? "?"} ms, p95 ${s.p95Ms ?? "?"} ms${s.errors === null ? "" : `, ${s.errors} errors`}`).join("\n")}`]
    : [`No spans match ${ask.query} from ${window}.`]; });
