/**
 * Releases: what each rollout contained, which problems began after it, and what became of the pull requests made
 * for a problem. Everything here is a join over facts other modules stored (a deployment and its rollout time, a
 * problem's first provider time, the checkout's history) plus read-only answers from the Git host.
 *
 * - A release is a deployment that had a previous revision. Its commits are the checkout's `previous..revision`
 *   (or, for a rollback, the commits taken out). Each commit's pull request is read from its subject, or asked of the
 *   host once.
 * - A problem starts after the release whose rollout is the latest at or before its first provider time. The
 *   commits of that release that the problem's evidence points at are its suspects, ranked by code, with the reason.
 * - A pull request linked to a problem is followed until it merges, the merge is running in the problem's
 *   environment, and a day has shown whether the problem stopped. One that goes on comes back to Needs you.
 *
 * Nothing here decides a verdict or changes the host. Network and Git reads happen outside transactions.
 */
import { Effect, Schema } from "effect";
import { AppConfig, LIMITS } from "./config.ts";
import { clock } from "./clock.ts";
import { run as exec } from "./exec.ts";
import { stillHappening } from "./inbox.ts";
import { checksBySeq, latencyBySeq, type LatencyView } from "./latency.ts";
import { addNote } from "./notes.ts";
import { commitRiskFlags } from "./outlook.ts";
import { parseJson, sDecode, sField, sObj, sText, time } from "./parse.ts";
import { clean } from "./redact.ts";
import { contains, ensure, git, log, webBase, type Commit } from "./repo.ts";
import { type Clean, fold, json, Store, sql } from "./store.ts";

/** The pull request a commit's subject names: the host's merge commit, or the "(#N)" a squash merge appends. */
export const pullNumber = (subject: string): number | null => {
  const m = /^Merge pull request #(\d+)\b/.exec(subject) ?? /\(#(\d+)\)\s*$/.exec(subject);
  return m ? Number(m[1]) : null;
};

export interface Suspect { readonly sha: string; readonly why: ReadonlyArray<string> }

/** Words of a problem's title that say nothing about where it is. */
const COMMON = new Set(["error", "errors", "warn", "warning", "info", "fatal", "failed", "failure", "exception", "after", "with", "from", "that", "this", "have", "been", "could", "cannot", "null", "undefined", "true", "false", "none", "over", "took", "longer", "than", "since", "above", "below", "request", "response", "status", "code", "http", "https"]);
const lastSegment = (path: string) => path.split("/").at(-1) ?? path;

/**
 * The commits of a release that a problem's evidence points at, strongest first, each with why: it changes a file
 * the evidence names, or it shares the title's own words. A release of one commit has that commit as its suspect.
 */
export function rank(commits: ReadonlyArray<Pick<Commit, "sha" | "subject" | "paths">>, title: string, evidence: string): Suspect[] {
  const text = fold(`${title}\n${evidence}`);
  const words = [...new Set(fold(title).match(/[a-z][a-z0-9_]{3,}/g) ?? [])].filter((word) => !COMMON.has(word));
  const scored = commits
    .map((c) => {
      const named = c.paths.filter((p) => text.includes(fold(p)) || (lastSegment(p).length >= 6 && text.includes(fold(lastSegment(p)))));
      const about = fold(`${c.subject} ${c.paths.join(" ")}`);
      const shared = words.filter((word) => about.includes(word));
      const why = [...named.slice(0, 2).map((p) => `changes ${p}, which the evidence names`), ...(shared.length ? [`is about ${shared.slice(0, 3).join(", ")}`] : [])];
      return { sha: c.sha, why, score: named.length * 5 + shared.length * 2 };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
  if (!scored.length && commits.length === 1) return [{ sha: commits[0]!.sha, why: ["is the only commit in the release"] }];
  return scored.map(({ sha, why }) => ({ sha, why }));
}

// ---------------------------------------------------------------- what the host says

const HostPull = sObj({
  number: sField(Schema.Number), title: sText, url: sText, html_url: sText, state: sText, isDraft: sField(Schema.Boolean), draft: sField(Schema.Boolean),
  mergedAt: sText, merged_at: sText, headRefName: sText, merge_commit_sha: sText,
  mergeCommit: sField(sObj({ oid: sText })), author: sField(sObj({ login: sText })), user: sField(sObj({ login: sText })), head: sField(sObj({ ref: sText })),
});
const decodePull = sDecode(HostPull), decodePulls = sDecode(Schema.Array(HostPull));

interface PullFacts { url: string; number: number; title: string | null; state: "draft" | "open" | "merged" | "closed"; author: string | null; head: string | null; mergeCommit: string | null; mergedMs: number | null }

/** One pull request as `gh pr view --json` or the REST API describes it; undefined when it is not recognisably one. */
function pullFacts(value: unknown): PullFacts | undefined {
  const p = decodePull(value);
  const url = (p?.url ?? p?.html_url)?.replace(/\/+$/, "");
  if (!p || p.number === undefined || !url || !/\/pull\/\d+$/.test(url)) return undefined;
  const mergedMs = time(p.mergedAt ?? p.merged_at ?? ""), state = fold(p.state ?? "");
  return {
    url, number: p.number, title: p.title ? clean(p.title, 200) : null,
    state: mergedMs !== null || state === "merged" ? "merged" : state === "closed" ? "closed" : p.isDraft || p.draft ? "draft" : "open",
    author: p.author?.login ?? p.user?.login ?? null, head: p.headRefName ?? p.head?.ref ?? null,
    mergeCommit: p.mergeCommit?.oid ?? (mergedMs !== null ? p.merge_commit_sha ?? null : null), mergedMs,
  };
}

const PULL_FIELDS = "number,title,url,state,isDraft,mergedAt,mergeCommit,author,headRefName";

// ---------------------------------------------------------------- loading a release

interface Due { seq: number; app: string; environment: string; revision: string; previous: string; by_ms: number }
type Loaded =
  | { state: "waiting" | "unreadable"; reason: string }
  | { state: "loaded"; kind: "forward" | "rollback" | "diverged"; total: number; commits: ReadonlyArray<Commit & { pull: PullFacts | { url: string; number: number } | null }> };

/** Reads one release from the checkout and, for commits whose subject names no pull request, the host. */
const read = Effect.fnUntraced(function* (d: Due) {
  const config = yield* AppConfig, checkout = config.apps[d.app]?.checkout;
  const late = clock.now() - d.by_ms > LIMITS.releaseGiveUpMs;
  const waiting = (reason: string): Loaded => ({ state: late ? "unreadable" : "waiting", reason });
  if (!checkout) return { state: "unreadable", reason: `${d.app} has no checkout configured` } satisfies Loaded;
  for (const sha of [d.revision, d.previous])
    if (!(yield* ensure(checkout, sha))) return waiting(`commit ${sha.slice(0, 12)} is not in ${checkout} (after git fetch); is the image tag or overwatch.dev/revision a commit of this repository?`);
  const forward = yield* contains(checkout, d.revision, d.previous);
  const kind = forward ? "forward" : (yield* contains(checkout, d.previous, d.revision)) ? "rollback" : "diverged";
  // A rollback's commits are the ones it took out of the environment.
  const range = kind === "rollback" ? `${d.revision}..${d.previous}` : `${d.previous}..${d.revision}`;
  const commits = yield* log(checkout, ["-n", String(LIMITS.releaseCommits), range]);
  if (!commits) return waiting(`git could not list ${range} in ${checkout}`);
  const counted = yield* git(checkout, ["rev-list", "--count", range], 10_000);
  const base = yield* webBase(checkout);
  let asked = 0;
  const withPulls: Array<Commit & { pull: PullFacts | { url: string; number: number } | null }> = [];
  for (const c of commits) {
    const named = pullNumber(c.subject);
    if (named !== null) { withPulls.push({ ...c, pull: base ? { url: `${base}/pull/${named}`, number: named } : null }); continue; }
    if (!config.github || !base || asked >= LIMITS.hostLookupsPerRelease) { withPulls.push({ ...c, pull: null }); continue; }
    asked++;
    const r = yield* exec("gh", ["api", `repos/{owner}/{repo}/commits/${c.sha}/pulls`], { cwd: checkout, timeoutMs: 20_000 });
    const found = (r.code === 0 ? decodePulls(parseJson(r.stdout)) ?? [] : []).map(pullFacts).filter((p) => p !== undefined);
    withPulls.push({ ...c, pull: found.find((p) => p.state === "merged") ?? found[0] ?? null });
  }
  return { state: "loaded", kind, total: Math.max(commits.length, Number(counted.stdout.trim()) || 0), commits: withPulls } satisfies Loaded; });

/** Stores what the host said of a pull request, keeping what an earlier, fuller answer gave. */
const savePull = (w: import("./store.ts").Writer, app: string, p: PullFacts | { url: string; number: number; title?: string | null }, checkedMs: number | null) =>
  Effect.gen(function* () {
    yield* w.run("INSERT OR IGNORE INTO pulls (url, app, number) VALUES (?, ?, ?)", p.url as Clean, app as Clean, p.number);
    if (p.title) yield* w.run("UPDATE pulls SET title = ? WHERE url = ?", clean(p.title, 200), p.url as Clean);
    if (!("state" in p)) return;
    yield* w.run("UPDATE pulls SET state = ?, author = ?, head = ?, merge_commit = ?, merged_ms = ?, checked_ms = coalesce(?, checked_ms) WHERE url = ?",
      p.state as Clean, p.author === null ? null : clean(p.author, 80), p.head === null ? null : clean(p.head, 200), p.mergeCommit as Clean | null, p.mergedMs, checkedMs, p.url as Clean); });

/** Each pass: the newest deployments whose contents are not yet known, a few at a time; one still waiting is tried again later. */
const load = Effect.gen(function* () {
  const store = yield* Store, now = clock.now();
  const due = yield* store.all<Due>(
    `SELECT d.seq, d.app, d.environment, d.revision, d.previous, o.by_ms FROM deploys d JOIN rollouts o ON o.seq = d.seq LEFT JOIN releases r ON r.seq = d.seq
     WHERE d.previous IS NOT NULL AND (r.seq IS NULL OR (r.state = 'waiting' AND r.checked_ms <= ?)) ORDER BY d.seq DESC LIMIT 3`,
    now - LIMITS.releaseRetryMs);
  for (const d of due) {
    const loaded = yield* read(d);
    yield* store.tx((w) => Effect.gen(function* () {
      yield* w.run("INSERT INTO releases (seq, state, kind, commits, reason, checked_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (seq) DO UPDATE SET state = excluded.state, kind = excluded.kind, commits = excluded.commits, reason = excluded.reason, checked_ms = excluded.checked_ms",
        d.seq, loaded.state as Clean, (loaded.state === "loaded" ? loaded.kind : null) as Clean | null, loaded.state === "loaded" ? loaded.total : 0, loaded.state === "loaded" ? null : clean(loaded.reason, 400), now);
      if (loaded.state !== "loaded") return;
      for (const [position, c] of loaded.commits.entries()) {
        if (c.pull) yield* savePull(w, d.app, c.pull, "state" in c.pull ? now : null);
        yield* w.run("INSERT OR REPLACE INTO release_commits (seq, position, sha, subject, author, committed_at, files, insertions, deletions, paths, pull) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          d.seq, position, c.sha as Clean, c.subject as Clean, c.author as Clean, c.committedAt, c.files, c.insertions, c.deletions, json(c.paths), (c.pull?.url ?? null) as Clean | null);
      }
      yield* w.event("release", `${d.app}/${d.environment}` as Clean, { deploySeq: d.seq, revision: d.revision, previous: d.previous, kind: loaded.kind, commits: loaded.total, pulls: [...new Set(loaded.commits.flatMap((c) => (c.pull ? [c.pull.number] : [])))] }); }));
  }});

// ---------------------------------------------------------------- which release a problem started after

/** Each pass: every problem not yet placed gets the deployment whose rollout is the latest at or before its first provider time. */
const place = Effect.gen(function* () {
  const store = yield* Store;
  const fresh = yield* store.all<{ id: string; app: string; environment: string; first_ms: number; onset: number | null }>(
    "SELECT i.id, i.app, i.environment, i.first_ms, o.at_ms AS onset FROM incidents i LEFT JOIN onsets o ON o.incident = i.id WHERE NOT EXISTS (SELECT 1 FROM starts s WHERE s.incident = i.id) ORDER BY i.seq LIMIT 200");
  if (!fresh.length) return;
  yield* store.tx((w) => Effect.gen(function* () {
    for (const inc of fresh) {
      const onset = inc.onset ?? inc.first_ms;
      // Only a rollout Overwatch saw happen has a time; the revision already running when watching began is not a release.
      const deploy = yield* store.get<{ seq: number; by_ms: number }>(
        "SELECT d.seq, o.by_ms FROM deploys d JOIN rollouts o ON o.seq = d.seq WHERE d.app = ? AND d.environment = ? AND coalesce(o.after_ms, o.by_ms) <= ? ORDER BY d.seq DESC LIMIT 1",
        inc.app, inc.environment, onset);
      yield* w.run("INSERT OR IGNORE INTO starts (incident, deploy_seq, onset_ms, after_ms, ranked) VALUES (?, ?, ?, ?, ?)", inc.id as Clean, deploy?.seq ?? null, onset, deploy ? Math.max(0, onset - deploy.by_ms) : null, deploy ? 0 : 1);
    }}));
});

/** Each pass: once a release's commits are known, the suspects of each problem that started after it. */
const suspect = Effect.gen(function* () {
  const store = yield* Store;
  const waiting = yield* store.all<{ incident: string; deploy_seq: number; title: string; kind: string | null }>(
    `SELECT s.incident, s.deploy_seq, i.title, r.kind FROM starts s JOIN incidents i ON i.id = s.incident JOIN releases r ON r.seq = s.deploy_seq
     WHERE s.ranked = 0 AND r.state IN ('loaded', 'unreadable') LIMIT 100`);
  if (!waiting.length) return;
  const ranked: Array<{ incident: string; suspects: Suspect[] }> = [];
  for (const s of waiting) {
    // A rollback's commits were taken out: they cannot have introduced what came after it.
    const commits = s.kind === "rollback" ? [] : (yield* commitsOf(s.deploy_seq)).map((c) => ({ sha: c.sha, subject: c.subject, paths: c.paths }));
    const lines = yield* store.all<{ text: string }>(`SELECT text FROM lines WHERE incident = ? ORDER BY at_ms LIMIT ${LIMITS.linesPerProblem}`, s.incident);
    ranked.push({ incident: s.incident, suspects: rank(commits, s.title, lines.map((l) => l.text).join("\n")) });
  }
  yield* store.tx((w) => Effect.forEach(ranked, (r) => w.run("UPDATE starts SET suspects = ?, ranked = 1 WHERE incident = ?", json(r.suspects), r.incident as Clean), { discard: true })); });

// ---------------------------------------------------------------- following a pull request made for a problem

interface PullRow { url: string; app: string; number: number; title: string | null; state: string; author: string | null; head: string | null; merge_commit: string | null; merged_ms: number | null; checked_ms: number | null }

/** Each pass: fixes Overwatch published become links; open linked pull requests are asked after, a few at a time. */
const follow = Effect.gen(function* () {
  const store = yield* Store, config = yield* AppConfig, now = clock.now();
  const published = yield* store.all<{ incident: string; app: string; seq: number; url: string; number: number; title: string | null }>(
    `SELECT f.incident, f.app, f.seq, json_extract(f.data, '$.pr.url') AS url, json_extract(f.data, '$.pr.number') AS number, json_extract(f.data, '$.title') AS title FROM fixes f
     WHERE json_extract(f.data, '$.pr.url') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM links l WHERE l.incident = f.incident AND l.url = json_extract(f.data, '$.pr.url'))`);
  if (published.length)
    yield* store.tx((w) => Effect.forEach(published, (f) => Effect.andThen(savePull(w, f.app, f, null), w.run("INSERT OR IGNORE INTO links (incident, url, origin, seq) VALUES (?, ?, 'fix', ?)", f.incident as Clean, f.url as Clean, f.seq)), { discard: true }));
  if (!config.github) return;
  const due = yield* store.all<PullRow>(
    `SELECT p.* FROM pulls p WHERE p.state IN ('unknown', 'draft', 'open') AND EXISTS (SELECT 1 FROM links l WHERE l.url = p.url) AND (p.checked_ms IS NULL OR p.checked_ms <= ?)
     ORDER BY coalesce(p.checked_ms, 0) LIMIT ${LIMITS.pullsPerPass}`,
    now - LIMITS.pullEveryMs);
  for (const p of due) {
    const checkout = config.apps[p.app]?.checkout;
    const r = yield* exec("gh", ["pr", "view", p.url, "--json", PULL_FIELDS], { ...(checkout ? { cwd: checkout } : {}), timeoutMs: 20_000 });
    const seen = r.code === 0 ? pullFacts(parseJson(r.stdout)) : undefined;
    yield* store.tx((w) => Effect.gen(function* () {
      // No answer: asked again after the same wait, and nothing is assumed about it meanwhile.
      if (!seen) return void (yield* w.run("UPDATE pulls SET checked_ms = ? WHERE url = ?", now, p.url as Clean));
      yield* savePull(w, p.app, { ...seen, url: p.url }, now);
      if (seen.state === p.state) return;
      for (const l of yield* store.all<{ incident: string }>("SELECT incident FROM links WHERE url = ?", p.url))
        yield* w.event("pull", l.incident as Clean, { url: p.url, number: p.number, state: seen.state, title: seen.title ?? p.title }); }));
  }});

/** The time a deployment took effect: its rollout as the cluster or the collector's observations give it. */
const DEPLOYED_AT = "coalesce((SELECT by_ms FROM rollouts o WHERE o.seq = d.seq), (SELECT at_ms FROM events e WHERE e.seq = d.seq))";

/** Each pass: a merged pull request is looked for in what its problem's environment runs; the first deployment that has it is where it shipped. */
const ship = Effect.gen(function* () {
  const store = yield* Store, config = yield* AppConfig, now = clock.now();
  const merged = yield* store.all<{ incident: string; url: string; number: number; merge_commit: string; app: string; environment: string }>(
    `SELECT l.incident, l.url, p.number, p.merge_commit, i.app, i.environment FROM links l JOIN pulls p ON p.url = l.url JOIN incidents i ON i.id = l.incident
     WHERE p.state = 'merged' AND p.merge_commit IS NOT NULL AND l.shipped_seq IS NULL AND (l.checked_ms IS NULL OR l.checked_ms <= ?) LIMIT 10`,
    now - LIMITS.pullEveryMs);
  for (const m of merged) {
    const checkout = config.apps[m.app]?.checkout;
    let shipped: { seq: number; revision: string } | null = null;
    if (checkout && (yield* ensure(checkout, m.merge_commit)))
      for (const d of yield* store.all<{ seq: number; revision: string }>("SELECT seq, revision FROM deploys WHERE app = ? AND environment = ? ORDER BY seq DESC LIMIT 20", m.app, m.environment)) {
        if (!(yield* ensure(checkout, d.revision)) || !(yield* contains(checkout, d.revision, m.merge_commit))) break;
        shipped = d;
      }
    yield* store.tx((w) => Effect.gen(function* () {
      yield* w.run("UPDATE links SET checked_ms = ?, shipped_seq = ? WHERE incident = ? AND url = ?", now, shipped?.seq ?? null, m.incident as Clean, m.url as Clean);
      if (shipped) yield* w.event("shipped", m.incident as Clean, { url: m.url, number: m.number, revision: shipped.revision, deploySeq: shipped.seq, environment: m.environment }); }));
  }});

/** Each pass: after a fix shipped, whether the problem went on (it comes back to the owner) or a day passed without it. */
const outcome = Effect.gen(function* () {
  const store = yield* Store, config = yield* AppConfig, now = clock.now();
  const shipped = yield* store.all<{ incident: string; url: string; number: number; last_ms: number; app: string; environment: string; revision: string; at_ms: number | null }>(
    `SELECT l.incident, l.url, p.number, i.last_ms, i.app, i.environment, d.revision, ${DEPLOYED_AT} AS at_ms FROM links l JOIN pulls p ON p.url = l.url JOIN incidents i ON i.id = l.incident JOIN deploys d ON d.seq = l.shipped_seq
     WHERE l.outcome IS NULL`);
  for (const s of shipped) {
    if (s.at_ms === null) continue;
    // Pods of the old revision can still log while the new ones come up: one polling interval, at least ten minutes.
    const grace = Math.max(config.watchers.find((w) => w.app === s.app && w.environment === s.environment)?.everyMs ?? 0, 600_000);
    const held = s.last_ms > s.at_ms + grace ? false : now - s.at_ms >= LIMITS.heldAfterMs ? true : null;
    if (held === null) continue;
    yield* store.tx((w) => Effect.gen(function* () {
      const seq = yield* w.event("outcome", s.incident as Clean, { url: s.url, number: s.number, revision: s.revision, held });
      yield* w.run("UPDATE links SET outcome = ?, outcome_seq = ? WHERE incident = ? AND url = ? AND outcome IS NULL", (held ? "held" : "recurred") as Clean, seq, s.incident as Clean, s.url as Clean);
      // Kept for the next investigation of this app: whether this fix worked is the most useful thing to know about it.
      const told = yield* store.get<{ title: string; pull: string | null }>("SELECT i.title, (SELECT title FROM pulls WHERE url = ?) AS pull FROM incidents i WHERE i.id = ?", s.url, s.incident);
      yield* addNote(w, { app: s.app, incident: s.incident, origin: "overwatch", kind: "outcome", text: `Fix #${s.number}${told?.pull ? ` (${told.pull})` : ""} for «${told?.title ?? s.incident}» shipped in ${s.revision.slice(0, 12)} and ${held ? "held: the problem was not seen again in the day after" : "did not hold: the problem kept happening"}.` });
      if (!held) yield* stillHappening(w, s.incident, seq, `The fix (#${s.number}) shipped in ${s.revision.slice(0, 7)}, but it is still happening.`); }));
  }});

/** One scheduler pass of this module's work. Each step is bounded, and a failure of one is logged, not fatal. */
export const tick = Effect.gen(function* () {
  yield* load;
  yield* place;
  yield* suspect;
  yield* follow;
  yield* ship;
  yield* outcome; });

// ---------------------------------------------------------------- what the page and the tools read

export interface PullView { readonly url: string; readonly number: number; readonly title: string | null; readonly state: string; readonly author: string | null; readonly mergedMs: number | null; readonly checkedMs: number | null }
export interface CommitView {
  readonly sha: string; readonly subject: string; readonly author: string; readonly committedAt: number; readonly files: number; readonly insertions: number; readonly deletions: number;
  readonly paths: ReadonlyArray<string>; readonly flags: ReadonlyArray<string>; readonly pull: PullView | null;
  /** Why this commit is a suspect for the problem being read; empty when it is not, or when no problem is. */
  readonly why: ReadonlyArray<string>;
}
export interface ReleaseView {
  readonly seq: number; readonly app: string; readonly environment: string; readonly revision: string; readonly previous: string | null;
  /** When it rolled out, and whether the cluster said so (`exact`) or it is when the collector first saw it. */
  readonly atMs: number | null; readonly exact: boolean;
  /** `first`: the revision already running when watching began, so not a release Overwatch saw. */
  readonly state: "loaded" | "waiting" | "unreadable" | "first"; readonly kind: "forward" | "rollback" | "diverged" | null;
  readonly total: number; readonly reason: string | null; readonly commits: ReadonlyArray<CommitView>;
  /** Whether each endpoint's latency was compared before and after it (null: not yet, or no Datadog source), and what got worse. */
  readonly compared: { readonly state: string; readonly reason: string | null } | null; readonly worse: ReadonlyArray<LatencyView>;
}

const pullView = (p: PullRow): PullView => ({ url: p.url, number: p.number, title: p.title, state: p.state, author: p.author, mergedMs: p.merged_ms, checkedMs: p.checked_ms });

const commitsOf = Effect.fnUntraced(function* (seq: number) {
  const pulls = new Map((yield* sql.all<PullRow>("SELECT p.* FROM pulls p WHERE p.url IN (SELECT pull FROM release_commits WHERE seq = ?)", seq)).map((p) => [p.url, pullView(p)]));
  return (yield* sql.all<{ sha: string; subject: string; author: string; committed_at: number; files: number; insertions: number; deletions: number; paths: string; pull: string | null }>(
    "SELECT * FROM release_commits WHERE seq = ? ORDER BY position", seq,
  )).map((c): CommitView => {
    const paths = JSON.parse(c.paths) as string[];
    return { sha: c.sha, subject: c.subject, author: c.author, committedAt: c.committed_at, files: c.files, insertions: c.insertions, deletions: c.deletions, paths, flags: commitRiskFlags(paths, c.subject, c.insertions, c.deletions), pull: c.pull ? pulls.get(c.pull) ?? null : null, why: [] };
  }); });

interface ReleaseRow { seq: number; app: string; environment: string; revision: string; previous: string | null; at_ms: number | null; exact: number | null; state: string | null; kind: string | null; commits: number | null; reason: string | null }
const RELEASE = `SELECT d.seq, d.app, d.environment, d.revision, d.previous, ${DEPLOYED_AT} AS at_ms, (SELECT exact FROM rollouts o WHERE o.seq = d.seq) AS exact, r.state, r.kind, r.commits, r.reason
  FROM deploys d LEFT JOIN releases r ON r.seq = d.seq`;

const releaseView = Effect.fnUntraced(function* (r: ReleaseRow) {
  return {
    seq: r.seq, app: r.app, environment: r.environment, revision: r.revision, previous: r.previous, atMs: r.at_ms, exact: r.exact === 1,
    state: r.previous === null ? "first" : ((r.state ?? "waiting") as ReleaseView["state"]), kind: r.kind as ReleaseView["kind"], total: r.commits ?? 0, reason: r.reason,
    commits: r.state === "loaded" ? yield* commitsOf(r.seq) : [],
    compared: (yield* checksBySeq).get(r.seq) ?? null, worse: (yield* latencyBySeq).get(r.seq) ?? [],
  } satisfies ReleaseView; });

/** The release a problem started after, with its suspects first and marked; null when no rollout was seen before it. */
export const startOf = Effect.fnUntraced(function* (incident: string) {
  const start = yield* sql.get<{ deploy_seq: number | null; onset_ms: number; after_ms: number | null; suspects: string; ranked: number }>("SELECT * FROM starts WHERE incident = ?", incident);
  const row = start?.deploy_seq == null ? undefined : yield* sql.get<ReleaseRow>(`${RELEASE} WHERE d.seq = ?`, start.deploy_seq);
  if (!start || !row) return null;
  const release = yield* releaseView(row), why = new Map((JSON.parse(start.suspects) as Suspect[]).map((s) => [s.sha, s.why]));
  const commits = release.commits.map((c) => ({ ...c, why: why.get(c.sha) ?? [] })).sort((a, b) => Number(b.why.length > 0) - Number(a.why.length > 0));
  // Whether a newer release has replaced the one it started after, in the same environment.
  const latest = (yield* sql.get<{ seq: number }>("SELECT max(seq) AS seq FROM deploys WHERE app = ? AND environment = ?", release.app, release.environment))?.seq ?? release.seq;
  return { onsetMs: start.onset_ms, afterMs: start.after_ms, current: latest === release.seq, release: { ...release, commits } }; });

export interface LinkView extends PullView { readonly origin: "fix" | "session"; readonly linkedSeq: number; readonly shipped: { readonly seq: number; readonly revision: string; readonly environment: string; readonly atMs: number | null } | null; readonly outcome: "held" | "recurred" | null }

/** The pull requests made for a problem, oldest first, with how far each has got. */
export const pullsOf = Effect.fnUntraced(function* (incident: string) {
  return (yield* sql.all<PullRow & { origin: "fix" | "session"; seq: number; shipped_seq: number | null; outcome: "held" | "recurred" | null; revision: string | null; environment: string | null; at_ms: number | null }>(
    `SELECT p.*, l.origin, l.seq, l.shipped_seq, l.outcome, d.revision, d.environment, ${DEPLOYED_AT} AS at_ms FROM links l JOIN pulls p ON p.url = l.url LEFT JOIN deploys d ON d.seq = l.shipped_seq WHERE l.incident = ? ORDER BY l.seq`,
    incident,
  )).map((p): LinkView => ({ ...pullView(p), origin: p.origin, linkedSeq: p.seq, shipped: p.shipped_seq === null || p.revision === null ? null : { seq: p.shipped_seq, revision: p.revision, environment: p.environment!, atMs: p.at_ms }, outcome: p.outcome })); });

/** GET /v2/releases: an app's (or every app's) deployments, newest first, each with what started after it and what shipped in it. */
export const releases = Effect.fnUntraced(function* (app: string | null, limit = 30) {
  const rows = yield* sql.all<ReleaseRow>(`${RELEASE} WHERE (? IS NULL OR d.app = ?) ORDER BY d.seq DESC LIMIT ?`, app, app, Math.min(Math.max(1, limit), 100));
  const out = [];
  for (const r of rows) {
    const started = yield* sql.all<{ id: string; title: string; severity: string; active: number; after_ms: number | null }>(
      "SELECT i.id, i.title, i.severity, i.active, s.after_ms FROM starts s JOIN incidents i ON i.id = s.incident WHERE s.deploy_seq = ? ORDER BY s.onset_ms", r.seq);
    const shipped = yield* sql.all<{ incident: string; url: string; number: number; title: string | null; outcome: string | null }>(
      "SELECT l.incident, l.url, p.number, p.title, l.outcome FROM links l JOIN pulls p ON p.url = l.url WHERE l.shipped_seq = ?", r.seq);
    out.push({ ...(yield* releaseView(r)), started: started.map((s) => ({ id: s.id, title: s.title, severity: s.severity, active: s.active === 1, afterMs: s.after_ms })), shipped });
  }
  return { releases: out }; });

/** What a release contained, in a line each, for the snapshot's deployments: enough for a card, without its commits. */
export const releaseSummaries = Effect.gen(function* () {
  const pulls = new Map<number, number[]>();
  for (const c of yield* sql.all<{ seq: number; number: number }>("SELECT DISTINCT c.seq, p.number FROM release_commits c JOIN pulls p ON p.url = c.pull ORDER BY c.seq, c.position"))
    pulls.set(c.seq, [...(pulls.get(c.seq) ?? []), c.number]);
  const started = new Map((yield* sql.all<{ seq: number; n: number }>("SELECT deploy_seq AS seq, count(*) AS n FROM starts WHERE deploy_seq IS NOT NULL GROUP BY deploy_seq")).map((s) => [s.seq, s.n]));
  return new Map((yield* sql.all<{ seq: number; state: string; kind: string | null; commits: number }>("SELECT seq, state, kind, commits FROM releases")).map((r) => [
    r.seq, { state: r.state, kind: r.kind, commits: r.commits, pulls: (pulls.get(r.seq) ?? []).slice(0, 8), started: started.get(r.seq) ?? 0 }])); });

/**
 * The release a problem started after, as lines of text for a prompt or a handoff: when, which revisions, and its
 * commits with the suspects marked. Empty when no rollout was seen before the problem.
 */
export const releaseContext = Effect.fnUntraced(function* (incident: string) {
  const start = yield* startOf(incident);
  if (!start) return [] as string[];
  const { release: r, afterMs } = start, minutes = afterMs === null ? null : Math.round(afterMs / 60_000);
  const head = `First seen ${minutes === null ? "after" : minutes < 90 ? `${minutes} min after` : `${Math.round(minutes / 60)} h after`} release ${r.revision.slice(0, 12)} rolled out to ${r.environment} (${r.exact ? "at" : "observed by"} ${r.atMs === null ? "an unknown time" : new Date(r.atMs).toISOString()}; previous ${r.previous?.slice(0, 12) ?? "unknown"})${start.current ? "" : "; a newer release has replaced it since"}.`;
  if (r.state !== "loaded") return [head, `Its commits could not be read: ${r.reason ?? "not read yet"}.`];
  const about = r.kind === "rollback" ? `It was a rollback that took out ${r.total} commit${r.total === 1 ? "" : "s"}:` : `Its ${r.total} commit${r.total === 1 ? "" : "s"}${r.total > r.commits.length ? ` (the newest ${r.commits.length})` : ""}:`;
  return [head, about, ...r.commits.slice(0, 20).map((c) => `- ${c.sha.slice(0, 12)} ${c.subject}${c.pull && !c.subject.includes(`#${c.pull.number}`) ? ` (#${c.pull.number})` : ""} by ${c.author || "unknown"}; ${c.files} file${c.files === 1 ? "" : "s"}: ${c.paths.slice(0, 4).join(", ")}${c.why.length ? ` [suspect: ${c.why.join("; ")}]` : ""}`)]; });
