/**
 * The inbox: four groups, the owner's three ways out (Done, Later, Never) with undo, seen marks, and the decisions
 * that bring a problem back. Every decision is made in the single writer's transaction that commits its cause, and
 * is ordered by `events.seq`: a trigger qualifies only when its seq is after the action's.
 *
 * Deadlines (Done's grace, Later's time) are stored as a wall-clock time and the delay the owner chose; the live
 * deadline is bounded by that delay on the monotonic clock, also after a restart, so a wall clock set back cannot
 * postpone one.
 */
import { Effect, Option, Predicate } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { AppConfig, policyFor, type Config } from "./config.ts";
import { clock } from "./clock.ts";
import { ApiError, apiError, type Full } from "./errors.ts";
import { clean } from "./redact.ts";
import { fold, json, Store, type Clean, type Writer, sql } from "./store.ts";

type Kind = "done" | "later" | "never";
interface Way { kind: Kind; seq: number; untilMs: number | null; when: "worse" | null; reason: string | null; atMs: number; delayMs: number | null; count: number; baseline: number; exact?: boolean; severity: string; previous: Way | null }
interface Row { id: string; app: string; environment: string; source: string; title: string; severity: string; count: number; exact: number; active: number; way: string | null; returned: string | null; seen_seq: number; first_seq: number; decided_seq: number; seq: number; first_ms: number; last_ms: number }

import { groupFor, leadOf, subjectsOf, workGroups } from "./workgroups.ts";

export const GROUPS = ["needsYou", "new", "working", "quiet"] as const;
export type Group = (typeof GROUPS)[number];
export const HOUR = 3_600_000;
const RANK: Record<string, number> = { info: 0, warn: 1, error: 2 };
const production = (environment: string) => /^(prod|production)$/i.test(environment);
const parse = <T>(text: string | null): T | null => (text ? (JSON.parse(text) as T) : null);
export const publicWay = (w: Way | null) => (w ? { kind: w.kind, seq: w.seq, untilMs: w.untilMs, when: w.when, reason: w.reason } : null);

/** Live deadlines on the monotonic clock, rebuilt at start (rebuild()) as at most their stored delay. */
const live = new Map<string, number>();

const deadlineOf = (w: Way) => (w.kind === "done" ? w.atMs + w.delayMs! : w.untilMs);


/**
 * At start: every stored deadline gets its live bound now, before any arrival or pass looks at it, so the time a
 * process was down counts by the wall clock and a wall clock set back cannot stretch it past the owner's delay.
 */
export const rebuild = Effect.gen(function* () {
  const now = clock.now();
  for (const row of yield* sql.all<Row>("SELECT id, way FROM incidents WHERE way IS NOT NULL")) {
    const way = parse<Way>(row.way)!;
    const at = deadlineOf(way);
    if (at !== null && way.delayMs !== null) live.set(`${row.id}:${way.seq}`, clock.mono() + Math.min(Math.max(0, at - now), way.delayMs));
  }});
export function passed(key: string, wallAt: number, delay: number, strict: boolean): boolean {
  const now = clock.now();
  if (strict ? now > wallAt : now >= wallAt) return true;
  if (!live.has(key)) live.set(key, clock.mono() + Math.min(Math.max(0, wallAt - now), delay));
  return strict ? clock.mono() > live.get(key)! : clock.mono() >= live.get(key)!;
}

/** `raised`: each raised problem with the reason when Overwatch raised it (null when the owner did). */
type Open = Set<string> & { undecided: Set<string>; raised: Map<string, string | null> };
/** Subjects with outstanding work (a question or an investigation queued or running), and those left undecided. */
const openJobs = Effect.gen(function* () {
  const open = new Set((yield* sql.all<{ subject: string }>("SELECT DISTINCT subject FROM jobs WHERE kind IN ('ask', 'investigation') AND state IN ('queued', 'running')")).map((r) => r.subject));
  const undecided = new Set(
    (yield* sql.all<{ subject: string }>(
      `SELECT j.subject FROM jobs j WHERE j.kind = 'investigation' AND j.state = 'completed' AND json_extract(j.result, '$.verdict') = 'unsure'
       AND j.created_seq = (SELECT max(created_seq) FROM jobs k WHERE k.subject = j.subject AND k.kind = 'investigation' AND k.state = 'completed')`,
    )).map((r) => r.subject));
  // Raised by the owner: its latest raise-or-decision event is a raise (Done, Later, Never or a lower ends it).
  const raised = new Map((yield* sql.all<{ subject: string; reason: string | null }>(
    "SELECT subject, json_extract(data, '$.reason') AS reason FROM events e WHERE kind = 'raised' AND json_extract(data, '$.on') AND seq = (SELECT max(seq) FROM events f WHERE f.subject = e.subject AND f.kind IN ('raised', 'action'))",
  )).map((r) => [r.subject, r.reason]));
  return Object.assign(open, { undecided, raised }) as Open; });

/** An incident's group now, for deciding whether a change moved it into Needs you. */
export const groupNow = Effect.fnUntraced(function* (id: string) {
  const row = yield* sql.get<Row>("SELECT id, way, active, severity, app, environment FROM incidents WHERE id = ?", id);
  return row ? groupOf(row, yield* openJobs, Option.getOrUndefined(yield* Effect.serviceOption(AppConfig))) : null; });

/** A row's group, or null once the owner has put it away. Running work wins over a raise and an undecided error. */
function groupOf(row: Pick<Row, "way" | "active" | "severity" | "app" | "environment" | "id">, open: ReadonlySet<string> & { undecided?: ReadonlySet<string>; raised?: ReadonlyMap<string, string | null> }, config?: Config): Group | null {
  if (row.way) return null;
  if (open.has(row.id)) return "working";
  const crit = config ? policyFor(config, row.app, row.environment).critical : production(row.environment);
  if ((row.active && row.severity === "error" && crit) || open.raised?.has(row.id)) return "needsYou";
  // An investigation that could not decide a critical problem leaves it for the owner.
  if (open.undecided?.has(row.id) && crit) return "needsYou";
  return row.active ? "new" : "quiet";
}

/** GET /v2/inbox */
export const inbox = Effect.gen(function* () {
  const open = yield* openJobs, cfg = Option.getOrUndefined(yield* Effect.serviceOption(AppConfig));
  const groups: Record<Group, string[]> = { needsYou: [], new: [], working: [], quiet: [] };
  for (const row of yield* sql.all<Row>("SELECT id, way, active, severity, app, environment FROM incidents WHERE way IS NULL ORDER BY first_seq, id")) {
    groups[groupOf(row, open, cfg)!].push(row.id);
  }
  const membership = new Map((yield* workGroups).flatMap((g) => g.members.map((id) => [id, g.lead] as const)));
  const shown = new Set<string>();
  for (const priority of ["working", "needsYou", "new", "quiet"] as const) {
    groups[priority] = groups[priority].flatMap((id) => {
      const lead = membership.get(id) ?? id;
      if (shown.has(lead)) return [];
      shown.add(lead);
      return [lead];
    });
  }
  return { seq: yield* sql.seq, groups }; });

/** The incident fields the page shows, for every incident in the snapshot. */
export const rows = Effect.gen(function* () {
  const open = yield* openJobs, cfg = Option.getOrUndefined(yield* Effect.serviceOption(AppConfig));
  const hour = Math.floor(clock.now() / HOUR);
  const spark = new Map<string, number[]>();
  for (const h of yield* sql.all<{ incident: string; hour: number; count: number }>("SELECT incident, hour, count FROM hourly WHERE hour > ?", hour - 24)) {
    const s = spark.get(h.incident) ?? Array(24).fill(0);
    s[23 - (hour - h.hour)] = h.count;
    spark.set(h.incident, s);
  }
  // A headline is a model's words about the problem: the latest investigation reading that gave one, else an AI lens.
  const told = new Map((yield* sql.all<{ id: string; headline: string | null; summary: string | null }>(`SELECT incident AS id, json_extract(spec, '$.title') AS headline, json_extract(spec, '$.summary') AS summary FROM lenses WHERE json_extract(spec, '$.source') = 'ai' UNION ALL SELECT * FROM (SELECT j.subject, json_extract(f.body, '$.title'), json_extract(f.body, '$.summary') FROM findings f JOIN runs r ON r.id = f.run_id JOIN jobs j ON j.id = r.job_id WHERE j.kind = 'investigation' AND json_type(j.inputs, '$.group') IS NULL AND json_extract(f.body, '$.title') IS NOT NULL ORDER BY f.verdict = 'real', f.rowid)`)).map((t) => [t.id, t] as const));
  // The release each problem started after, with the pull request of its first suspect, and its latest fix's standing.
  const pullOf = new Map((yield* sql.all<{ key: string; number: number }>("SELECT c.seq || ':' || c.sha AS key, p.number FROM release_commits c JOIN pulls p ON p.url = c.pull")).map((r) => [r.key, r.number]));
  const since = new Map((yield* sql.all<{ incident: string; seq: number; revision: string; after_ms: number | null; suspects: string }>(
    "SELECT s.incident, d.seq, d.revision, s.after_ms, s.suspects FROM starts s JOIN deploys d ON d.seq = s.deploy_seq",
  )).map((s) => {
    const first = (JSON.parse(s.suspects) as Array<{ sha: string }>)[0];
    return [s.incident, { seq: s.seq, revision: s.revision, afterMs: s.after_ms, pull: first ? pullOf.get(`${s.seq}:${first.sha}`) ?? null : null }]; }));
  const fix = new Map((yield* sql.all<{ incident: string; number: number; state: string; shipped_seq: number | null; outcome: string | null }>(
    "SELECT l.incident, p.number, p.state, l.shipped_seq, l.outcome FROM links l JOIN pulls p ON p.url = l.url ORDER BY l.seq",
  )).map((l) => [l.incident, { number: l.number, state: l.state, shipped: l.shipped_seq !== null, outcome: l.outcome }]));
  return (yield* sql.all<Row>("SELECT * FROM incidents ORDER BY seq, id")).map((r) => ({
    id: r.id, title: r.title, headline: told.get(r.id)?.headline ?? null, summary: told.get(r.id)?.summary ?? null, count: r.count, exact: r.exact === 1, severity: r.severity, app: r.app, environment: r.environment,
    source: r.source, active: r.active === 1, group: groupOf(r, open, cfg), raised: open.raised.has(r.id), raisedWhy: open.raised.get(r.id) ?? null, since: since.get(r.id) ?? null, pull: fix.get(r.id) ?? null, decidedSeq: r.decided_seq, way: publicWay(parse<Way>(r.way)), returned: parse<{ seq: number; causeSeq: number; code: string; reason: string }>(r.returned),
    seenSeq: r.seen_seq, firstSeq: r.first_seq, lastSeq: r.seq, firstMs: r.first_ms, lastMs: r.last_ms, spark: spark.get(r.id) ?? Array(24).fill(0),})); });

/** Distinct admissions of a problem over the trailing day, by the event time of each occurrence. */
const trailing = Effect.fnUntraced(function* (id: string) {
  return (yield* sql.get<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM hourly WHERE incident = ? AND hour > ?", id, Math.floor(clock.now() / HOUR) - 24))!.n; });

/** Brings a row back: one `returned` event after its cause, the disposition cleared, the problem active again. */
const ret = Effect.fnUntraced(function* (w: Writer, row: Row, code: string, causeSeq: number, actionSeq: number, reason: string) {
  const seq = yield* w.event("returned", row.id as Clean, { actionSeq, causeSeq, code, reason });
  yield* w.run("UPDATE incidents SET way = NULL, returned = ?, active = 1, streak = 0, decided_seq = ? WHERE id = ?", json({ seq, causeSeq, code, reason }), seq, row.id as Clean); });

const get = Effect.fnUntraced(function* (id: string) {
  return yield* sql.get<Row>("SELECT * FROM incidents WHERE id = ?", id); });
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * After a commit changed a problem (`added` new occurrences, its severity, or its activity): whether it comes back.
 * `before` is the row as it was before this commit (undefined when the commit created it).
 */
export const afterChange = Effect.fnUntraced(function* (w: Writer, id: string, before: { severity: string; active: number } | undefined, added: number, causeSeq: number) {
  const row = yield* get(id);
  if (!row) return;
  const way = parse<Way>(row.way);
  if (!way) {
    if (before && !before.active && added > 0) {
      const quieted = (yield* sql.get<{ seq: number | null }>("SELECT max(seq) AS seq FROM events WHERE kind = 'quieted' AND subject = ?", id))?.seq ?? 0;
      yield* ret(w, row, "recurred", causeSeq, quieted, `Happened again after going quiet: ${plural(added, "new occurrence")}.`);
    }
    return;
  }
  if (way.kind !== "done" && RANK[row.severity]! > RANK[way.severity]!) {
    return yield* ret(w, row, "severity", causeSeq, way.seq, `Severity rose from ${way.severity} to ${row.severity} since ${way.kind === "never" ? "Never" : "Later"}.`);
  }
  if (added === 0) return;
  const since = row.count - way.count;
  if (way.kind === "done") {
    // Decided on the service's own admission: what is admitted after the grace brings it back.
    if (passed(`${id}:${way.seq}`, way.atMs + way.delayMs!, way.delayMs!, true)) yield* ret(w, row, "again", causeSeq, way.seq, `Happened again since Done: ${plural(added, "new occurrence")} after the grace.`);
    return;
  }
  // A rate needs a known baseline: a count that was a lower bound when put away cannot be the denominator.
  const day = yield* trailing(id), base = Math.max(1, way.baseline), factor = way.kind === "never" ? 10 : 2;
  if (way.exact !== false && since >= 5 && day >= factor * base) {
    yield* ret(w, row, "worse", causeSeq, way.seq, `Worse: ${plural(since, "new occurrence")} since ${way.kind === "never" ? "Never" : "Later"}, ${day} in the last day against ${way.baseline} before.`);
  }});

/** A deploy of an app and environment brings back what was put away until something changes there. */
export const afterDeploy = Effect.fnUntraced(function* (w: Writer, app: string, environment: string, deploySeq: number, revision: string) {
  for (const row of yield* sql.all<Row>("SELECT * FROM incidents WHERE app = ? AND environment = ? AND way IS NOT NULL", app, environment)) {
    const way = parse<Way>(row.way)!;
    if (way.kind === "later" && !way.when && way.untilMs === null && deploySeq > way.seq) yield* ret(w, row, "deploy", deploySeq, way.seq, `Deployed ${revision.slice(0, 12)} since Later.`);
  }});

/** A fix shipped and the problem went on: it returns if it was put away, and otherwise is raised into Needs you. */
export const stillHappening = Effect.fnUntraced(function* (w: Writer, id: string, causeSeq: number, reason: string) {
  const row = yield* get(id);
  if (!row) return;
  const way = parse<Way>(row.way), before = yield* groupNow(id);
  if (way) yield* ret(w, row, "unfixed", causeSeq, way.seq, reason);
  else yield* w.event("raised", id as Clean, { on: true, by: "overwatch", reason });
  yield* announce(w, id, before, causeSeq); });

/** A finding on a problem brings it back when it was put away until something changes. */
export const afterFinding = Effect.fnUntraced(function* (w: Writer, subject: string, findingSeq: number, verdict: string) {
  const row = yield* get(subject);
  const way = parse<Way>(row?.way ?? null);
  if (row && way?.kind === "later" && !way.when && way.untilMs === null && findingSeq > way.seq) yield* ret(w, row, "finding", findingSeq, way.seq, `An investigation filed a finding (${verdict.replace("_", " ")}) since Later.`); });

/** Each scheduler pass: Later deadlines that have come, each with its durable deadline event first. */
export const deadlines = Effect.gen(function* () {
  const store = yield* Store;
  for (const row of yield* store.all<Row>("SELECT * FROM incidents WHERE way IS NOT NULL AND json_extract(way, '$.untilMs') IS NOT NULL")) {
    const way = parse<Way>(row.way)!;
    if (!passed(`${row.id}:${way.seq}`, way.untilMs!, way.delayMs!, false)) continue;
    yield* store.tx((w) => Effect.gen(function* () {
        if ((yield* get(row.id))?.decided_seq !== row.decided_seq) return;
        const seq = yield* w.event("deadline", row.id as Clean, { actionSeq: way.seq, untilMs: way.untilMs });
        yield* ret(w, row, "deadline", seq, way.seq, `The time you chose for Later has come.`); }));
  }});

const int = (v: unknown) => (Predicate.isNumber(v) && Number.isSafeInteger(v) ? v : null);
/** The basisSeq a request carries: the item's decidedSeq the owner was shown, or null when it names none. */
export const basisOf = (body: Record<string, unknown>): Effect.Effect<number | null, ApiError> => {
  if (body.basisSeq === undefined || body.basisSeq === null) return Effect.succeed(null);
  if (int(body.basisSeq) === null) return Effect.fail(apiError(400, "basisSeq is the decidedSeq that was shown"));
  return Effect.succeed(body.basisSeq as number);
};

/**
 * POST /v2/items/:id/action, a fenced route. Returns the seq of the action, or null when nothing changed. A decision
 * is bound to what the owner reviewed: given a basis (the decidedSeq they were shown), it is refused when the
 * disposition has changed since, so an old sheet in another tab cannot replace a newer decision.
 */
export const act = Effect.fn("act")(function* (id: string, body: Record<string, unknown>, basis: number | null): Effect.fn.Return<{ seq: number | null }, ApiError | Full, Store | AppConfig> {
  const store = yield* Store;
  const { seq, delayMs } = yield* store.tx((w) => applyAction(w, id, body, basis));
  if (delayMs != null) live.set(`${id}:${seq}`, clock.mono() + delayMs);
  return { seq }; });

const applyAction = Effect.fnUntraced(function* (w: Writer, id: string, body: Record<string, unknown>, basis: number | null) {
  const row = yield* get(id);
  if (!row) return yield* apiError(404, `no item ${id}`);
  const action = body.action;
  const way = parse<Way>(row.way);
  if (action !== "seen" && basis !== null && basis !== row.decided_seq) return yield* apiError(409, "this item was decided again since you looked; look again");
  if (action === "seen") {
    const through = int(body.throughSeq);
    if (through === null || through < 0 || through > (yield* sql.seq)) return yield* apiError(400, "throughSeq must be a seq from 0 to the current one");
    if (through <= row.seen_seq) return { seq: null };
    yield* w.run("UPDATE incidents SET seen_seq = ? WHERE id = ?", through, id as Clean);
    return { seq: yield* w.event("seen", id as Clean, { throughSeq: through }) };
  }
  if (action === "undo") {
    const actionSeq = int(body.actionSeq);
    if (actionSeq === null) return yield* apiError(400, "undo needs the actionSeq it undoes");
    if (!way || way.seq !== actionSeq) return yield* apiError(409, "that action is no longer the current one");
    const before = yield* groupNow(id);
    const seq = yield* w.event("action", id as Clean, { action: "undo", actionSeq, previous: publicWay(way), way: publicWay(way.previous) });
    yield* w.run("UPDATE incidents SET way = ?, decided_seq = ? WHERE id = ?", way.previous ? json(way.previous) : null, seq, id as Clean);
    yield* announce(w, id, before, seq); // back into Needs you: a new cause, told once
    return { seq };
  }
  // Raise: worth the owner's look, so in Needs you until it is put away or lowered. Link: a pull request made for it.
  if (action === "raise" || action === "lower") return way ? yield* apiError(409, "it is put away; put it back first") : { seq: yield* w.event("raised", id as Clean, { on: action === "raise" }) };
  if (action === "link") {
    const pr = Predicate.isString(body.url) ? /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)\/?$/.exec(body.url) : null;
    if (!pr) return yield* apiError(400, "url is a pull request address: https://host/owner/repo/pull/N");
    const url = clean(pr[0].replace(/\/$/, ""), 300), title = Predicate.isString(body.title) ? clean(body.title, 200) : null;
    const seq = yield* w.event("linked", id as Clean, { url, number: Number(pr[1]), title });
    // The link is kept as a row too, so the pull request can be followed to its merge and its release (src/releases.ts).
    yield* w.run("INSERT OR IGNORE INTO pulls (url, app, number, title) VALUES (?, ?, ?, ?)", url, row.app as Clean, Number(pr[1]), title);
    yield* w.run("INSERT OR IGNORE INTO links (incident, url, origin, seq) VALUES (?, ?, 'session', ?)", id as Clean, url, seq);
    return { seq };
  }
  if (action !== "done" && action !== "later" && action !== "never") return yield* apiError(400, "action is done, later, never, undo, seen, raise, lower or link");
  const untilMs = body.untilMs === undefined || body.untilMs === null ? null : int(body.untilMs);
  const when = body.when === undefined || body.when === null ? null : body.when;
  const reason = body.reason === undefined || body.reason === null ? null : body.reason;
  if (untilMs === null && body.untilMs !== undefined && body.untilMs !== null) return yield* apiError(400, "untilMs is a time in milliseconds");
  if (when !== null && when !== "worse") return yield* apiError(400, 'when is "worse"');
  if ((untilMs !== null || when !== null) && action !== "later") return yield* apiError(400, "untilMs and when belong to Later");
  if (untilMs !== null && when !== null) return yield* apiError(400, "Later takes a time or worse, not both");
  if (untilMs !== null && untilMs <= clock.now()) return yield* apiError(400, "untilMs must be in the future");
  if (reason !== null && (!Predicate.isString(reason) || reason.length > 500)) return yield* apiError(400, "reason is text of at most 500 characters");
  const grace = (yield* AppConfig).watchers.find((x) => x.app === row.app && x.environment === row.environment)?.everyMs ?? 600_000;
  const now = clock.now();
  const next: Way = {
    kind: action, seq: yield* w.next(), untilMs, when: when as "worse" | null, reason: reason === null ? null : clean(reason, 500), atMs: now,
    delayMs: action === "done" ? grace : untilMs !== null ? untilMs - now : null, count: row.count, baseline: yield* trailing(id), exact: row.exact === 1, severity: row.severity, previous: way,};
  const seq = yield* w.event("action", id as Clean, { action, previous: publicWay(way), way: publicWay(next) });
  if (seq !== next.seq) return yield* Effect.die(new Error("the event log moved during an action"));
  yield* w.run("UPDATE incidents SET way = ?, decided_seq = ?, seen_seq = max(seen_seq, seq) WHERE id = ?", json(next), seq, id as Clean);
  return { seq, delayMs: next.delayMs }; });

/** GET /v2/items/:id */
export const detail = Effect.fn("detail")(function* (id: string) {
  const row = (yield* rows).find((r) => r.id === id);
  if (!row) return yield* apiError(404, `no item ${id}`);
  const group = yield* groupFor(id);
  const subjects = group?.lead === id ? subjectsOf(group) : [id];
  const ids = JSON.stringify(subjects);
  const history = (yield* sql.all<{ seq: number; at_ms: number; kind: string; subject: string; data: string }>(
    "SELECT seq, at_ms, kind, subject, data FROM (SELECT * FROM events WHERE subject IN (SELECT value FROM json_each(?)) ORDER BY seq DESC LIMIT 200) ORDER BY seq",
    ids,
  )).map((e) => ({ seq: e.seq, atMs: e.at_ms, kind: e.kind, subject: e.subject, data: JSON.parse(e.data) }));
  const findings = (yield* sql.all<{ id: string; subject: string; jobId: string; verdict: string; claims: string; body: string }>(
    "SELECT f.id, j.subject, j.id AS jobId, f.verdict, f.claims, f.body FROM findings f JOIN runs r ON r.id = f.run_id JOIN jobs j ON j.id = r.job_id WHERE j.subject IN (SELECT value FROM json_each(?)) AND j.kind <> 'trial' ORDER BY f.rowid",
    ids,
  )).map((f) => ({ id: f.id, subject: f.subject, jobId: f.jobId, verdict: f.verdict, claims: JSON.parse(f.claims), body: JSON.parse(f.body) }));
  // What the owner asked about this item, with where each request stands.
  const requests = (yield* sql.all<{ job_id: string; text: string; mode: string; seq: number; state: string }>(
    "SELECT a.job_id, a.text, a.mode, a.seq, j.state FROM asks a JOIN jobs j ON j.id = a.job_id WHERE a.subject IN (SELECT value FROM json_each(?)) ORDER BY a.seq",
    ids,
  )).map((r) => ({ jobId: r.job_id, text: r.text, mode: r.mode, seq: r.seq, state: r.state }));
  const investigations = (yield* sql.all<{ id: string; subject: string; members: string | null; originalTitle: string | null; environment: string | null; state: string; result: string | null; created_seq: number; reason: string | null }>(
    "SELECT id, subject, state, result, created_seq, reason, json_extract(inputs, '$.group.members') AS members, json_extract(inputs, '$.title') AS originalTitle, json_extract(inputs, '$.environment') AS environment FROM jobs WHERE kind = 'investigation' AND subject IN (SELECT value FROM json_each(?)) ORDER BY created_seq",
    ids,
  )).map((j) => ({ jobId: j.id, subject: j.subject, members: j.members ? JSON.parse(j.members) as string[] : null, originalTitle: j.originalTitle, environment: j.environment, state: j.state, reason: j.reason, seq: j.created_seq, result: j.result ? JSON.parse(j.result) : null }));
  const corrections = (yield* sql.all<{ seq: number; app: string; job_id: string; text: string; date: string }>("SELECT * FROM corrections WHERE subject IN (SELECT value FROM json_each(?)) ORDER BY seq", ids)).map((c) => ({
    seq: c.seq, app: c.app, jobId: c.job_id, text: c.text, date: c.date,}));
  return { incident: row, history, findings, requests, investigations, turns: yield* turns("subject", subjects), corrections, promptTarget: yield* target(id), label: yield* label(id) }; });

/** Questions and their answers, in the order they were asked. */
export const turns = Effect.fnUntraced(function* (by: "subject" | "job_id", value: string | ReadonlyArray<string>) {
  return (yield* sql.all<{ key: string; seq: number; text: string; state: string; session_id: string | null; answer: string | null; reason: string | null; job_id: string; reads: number }>(
    `SELECT a.*, (SELECT count(*) FROM evidence e JOIN work k ON k.run_id = e.run_id WHERE k.ask_key = a.key) AS reads FROM asks a WHERE a.${by} IN (SELECT value FROM json_each(?)) ORDER BY a.seq`,
    JSON.stringify(typeof value === "string" ? [value] : value)))
    // `reads`: how many pieces of evidence the responder actually read for this answer. An answer cites none.
    .map((a) => ({ askSeq: a.seq, jobId: a.job_id, text: a.text, sessionId: a.session_id, state: a.state, answer: a.answer, reason: a.reason, reads: a.reads })); });

/** The deployed revision a subject is about (its app and environment), or null. */
const attribution = Effect.fnUntraced(function* (subject: string) {
  const place = subject.startsWith("env:")
    ? subject.slice(4).split("/")
    : subject.startsWith("src:")
      ? subject.slice(4).split("/").slice(0, 2)
      : subject.startsWith("cause:")
        ? Object.values((yield* sql.get<{ app: string; environment: string }>("SELECT i.app, i.environment FROM cause_members m JOIN incidents i ON i.id = m.incident WHERE m.cause = ? ORDER BY m.seq, i.id LIMIT 1", subject.slice(6))) ?? {})
      : Object.values((yield* sql.get<{ app: string; environment: string }>("SELECT app, environment FROM incidents WHERE id = ?", subject)) ?? {});
  return (yield* sql.get<{ revision: string }>("SELECT revision FROM deploys WHERE app = ? AND environment = ? ORDER BY seq DESC LIMIT 1", String(place[0] ?? ""), String(place[1] ?? "")))?.revision ?? null; });

/**
 * Where a prompt about a subject goes: the latest conversation on exactly this subject that is still eligible (not
 * superseded by New, not parked, and the deployed revision unchanged since it began), or a new one. Without
 * `attributed`, the revision is not compared (an item's detail).
 */
const target = Effect.fnUntraced(function* (subject: string, attributed = false) {
  const open = yield* sql.get<{ id: string; attribution: string | null }>(
    "SELECT id, attribution FROM jobs WHERE kind = 'ask' AND subject = ? AND closed = 0 AND state <> 'parked' ORDER BY created_seq DESC LIMIT 1",
    subject);
  const eligible = open && (!attributed || (open.attribution ?? null) === (yield* attribution(subject))) ? open : undefined;
  return { subject, mode: eligible ? "continue" : "new", jobId: eligible?.id ?? null }; });

/** A subject's label: an incident's title, an environment's or a source's name. Null when there is no such subject. */
export const label = Effect.fnUntraced(function* (subject: string) {
  const config = yield* AppConfig;
  if (subject.startsWith("env:")) return config.watchers.some((w) => `env:${w.app}/${w.environment}` === subject) ? subject.slice(4).replace("/", " / ") : null;
  if (subject.startsWith("src:")) return config.sources.some((s) => `src:${s.id}` === subject) ? subject.slice(4).replaceAll("/", " / ") : null;
  // A cause several problems share is a subject too: it can be asked about and opened like a problem.
  if (subject.startsWith("cause:")) return (yield* sql.get<{ title: string }>("SELECT title FROM causes WHERE id = ? AND dissolved = 0", subject.slice(6)))?.title ?? null;
  return (yield* sql.get<{ title: string }>("SELECT title FROM incidents WHERE id = ?", subject))?.title ?? null; });

/** GET /v2/focus */
export const focus = Effect.fn("focus")(function* (subject: string) {
  const name = yield* label(subject);
  if (name === null) return yield* apiError(404, "no such subject");
  return { subject, label: name, promptTarget: yield* target(yield* leadOf(subject), true), requestKey: `rk_${randomBytes(12).toString("hex")}` }; });

/** POST /v2/ask: the redacted intent and its job are durable before the reply; a key answers the same way forever. */
export const ask = Effect.fn("ask")(function* (body: Record<string, unknown>) {
  const { subject: requested, text, mode } = body;
  if (!Predicate.isString(requested) || (yield* label(requested)) === null) return yield* apiError(400, "unknown subject");
  if (!Predicate.isString(text) || !text.trim() || text.length > 4000) return yield* apiError(400, "text is required (at most 4,000 characters)");
  if (mode !== "auto" && mode !== "new" && mode !== "continue") return yield* apiError(400, "mode is auto, new or continue");
  const result = (r: { subject: string; job_id: string; mode: string }) => ({ jobId: r.job_id, target: { subject: r.subject, mode: r.mode, jobId: r.job_id } });
  const subject = requested;
  const cleaned = clean(text.trim(), 4000), digest = createHash("sha256").update(JSON.stringify([subject, text, mode])).digest("hex");
  const plan: Plan<{ jobId: string; target: { subject: string; mode: string; jobId: string } }, ApiError, Store | AppConfig> = {
    op: "ask",
    subject,
    body: { text, mode },
    change: (w, key) => Effect.gen(function* () {
        // Decided inside the receipt: a replay answers as the first request did, whatever happened since.
        const subject = yield* leadOf(requested);
        const open = (yield* target(subject, true)).jobId;
        if (mode === "continue" && !open) return yield* apiError(409, "there is no conversation on this subject that can continue");
        const effective = mode === "new" || !open ? "new" : "continue";
        const jobId = effective === "new" ? `job_${randomBytes(12).toString("hex")}` : open!;
        const seq = yield* w.event("asked", subject as Clean, { subject, jobId, mode: effective, text: cleaned });
        if (effective === "new") {
          // An explicit New supersedes the older conversations on this subject for later sends.
          yield* w.run("UPDATE jobs SET closed = 1 WHERE kind = 'ask' AND subject = ? AND closed = 0", subject as Clean);
          yield* w.run(
            "INSERT INTO jobs (id, kind, subject, title, state, reason, created_seq, attribution) VALUES (?, 'ask', ?, ?, 'queued', NULL, ?, ?)",
            jobId as Clean, subject as Clean, clean(cleaned, 200), seq, (yield* attribution(subject)) as Clean | null);
        } else yield* w.run("UPDATE jobs SET state = 'queued' WHERE id = ?", jobId as Clean);
        yield* w.run("INSERT INTO asks (key, subject, job_id, mode, text, digest, seq) VALUES (?, ?, ?, ?, ?, ?, ?)", key as Clean, subject as Clean, jobId as Clean, effective as Clean, cleaned, digest as Clean, seq);
        // The answer is a work item at the front of the queue: the owner does not wait behind automatic work.
        yield* w.run("INSERT INTO work (id, job_id, kind, slot, priority, state, ask_key, seq) VALUES (?, ?, 'answer', NULL, 0, 'queued', ?, ?)", `wk_${randomBytes(12).toString("hex")}` as Clean, jobId as Clean, key as Clean, seq);
        return result({ subject, job_id: jobId, mode: effective }); }),};
  return plan; });

/**
 * GET /v2/search: literal, case-insensitive, over real problems' titles, retained evidence and findings of real work,
 * and prompts; each subject once, newest matching seq first. Trial work is not searched. Matching folds Unicode case
 * (`fold`) in the service, since SQLite's own `lower()` folds only ASCII.
 */
export const search = Effect.fn("search")(function* (q: string, cursor: string | null = null) {
  const needle = fold(q.trim());
  if (!needle) return { items: [], nextCursor: null };
  const bind = createHash("sha256").update(needle).digest("hex").slice(0, 12);
  let offset = 0;
  if (cursor) {
    const m = /^s(\d{1,7})_([0-9a-f]{12})$/.exec(cursor);
    if (!m || m[2] !== bind) return yield* apiError(400, "cursor does not belong to this query");
    offset = Number(m[1]);
  }
  const candidates = [
    ...(yield* sql.all<{ subject: string; text: string; seq: number }>("SELECT id AS subject, title AS text, seq FROM incidents")),
    ...(yield* sql.all<{ subject: string; text: string; seq: number }>(
      `SELECT j.subject, e.text, j.created_seq AS seq FROM evidence e JOIN runs r ON r.id = e.run_id JOIN jobs j ON j.id = r.job_id WHERE j.kind <> 'trial'`)),
    ...(yield* sql.all<{ subject: string; text: string; seq: number }>(
      `SELECT j.subject, f.claims || ' ' || f.body AS text, j.created_seq AS seq FROM findings f JOIN runs r ON r.id = f.run_id JOIN jobs j ON j.id = r.job_id WHERE j.kind <> 'trial'`)),
    ...(yield* sql.all<{ subject: string; text: string; seq: number }>("SELECT subject, text, seq FROM asks"))];
  const best = new Map<string, { id: string; title: string; excerpt: string; seq: number }>();
  for (const h of candidates) {
    const at = fold(h.text).indexOf(needle);
    if (at < 0) continue;
    const prior = best.get(h.subject);
    if (prior && h.seq <= prior.seq) continue;
    const excerpt = clean(`${at > 60 ? "…" : ""}${h.text.slice(Math.max(0, at - 60), at + needle.length + 80)}${at + needle.length + 80 < h.text.length ? "…" : ""}`, 400);
    best.set(h.subject, { id: h.subject, title: (yield* label(h.subject)) ?? h.subject, excerpt, seq: h.seq });
  }
  // Every matching subject is reachable: pages of 50 in a stable order (newest matching seq, then ID).
  const all = [...best.values()].sort((a, b) => b.seq - a.seq || (a.id < b.id ? -1 : 1));
  const items = all.slice(offset, offset + 50);
  return { items, nextCursor: offset + 50 < all.length ? `s${offset + 50}_${bind}` : null }; });

/** Counts an occurrence by the hour of its event time, in the transaction that counts it. */
export const hourly = (w: Writer, incident: string, atMs: number, n = 1) =>
  w.run("INSERT INTO hourly (incident, hour, count) VALUES (?, ?, ?) ON CONFLICT (incident, hour) DO UPDATE SET count = count + excluded.count", incident as Clean, Math.floor(atMs / HOUR), n);

/** A local notification intent, once per subject and cause, in the transaction that moved the subject into Needs you. */
export const notify = Effect.fnUntraced(function* (w: Writer, subject: string, causeSeq: number, title: string, body: string) {
  const nid = `ntf_${createHash("sha256").update(JSON.stringify([subject, causeSeq])).digest("hex").slice(0, 24)}`;
  const inserted = yield* w.run(
    "INSERT OR IGNORE INTO notifications (id, subject, cause_seq, state, title, body) VALUES (?, ?, ?, 'queued', ?, ?)",
    nid as Clean, subject as Clean, causeSeq, clean(title, 200), clean(body, 400));
  if (inserted.changes) yield* w.event("notification_queued", subject as Clean, { id: nid, causeSeq }); });

/** After a change to a problem: if it has just moved into Needs you, the owner is told once for this cause. */
export const announce = Effect.fnUntraced(function* (w: Writer, subject: string, before: string | null, causeSeq: number) {
  if (before === "needsYou" || (yield* groupNow(subject)) !== "needsYou") return;
  const inc = (yield* sql.get<{ title: string; app: string; environment: string }>("SELECT title, app, environment FROM incidents WHERE id = ?", subject))!;
  const cfg = Option.getOrUndefined(yield* Effect.serviceOption(AppConfig));
  if (cfg && !policyFor(cfg, inc.app, inc.environment).notify) return;
  yield* notify(w, subject, causeSeq, `Overwatch: ${inc.app}/${inc.environment} needs you`, inc.title); });

/**
 * A keyed owner write, declared by its handler and executed only by the router (keyed()): what it is, about which
 * subject, with which body, the change, and optionally what to do after the receipt (an outbound step).
 */
export interface Plan<T, E = never, R = never> {
  readonly op: string;
  readonly subject: string;
  readonly body: unknown;
  readonly change: (w: Writer, key: string) => Effect.Effect<T, E | ApiError, R>;
  readonly after?: (result: T, key: string) => Effect.Effect<T, E | ApiError, R>;
}

/**
 * Every owner write route goes through here: the receipt and the change it protects commit in one transaction, so a
 * crash leaves both or neither. The same key with the same subject and body answers the same way forever; any other
 * subject or body is 409.
 */
export const keyed = <T, E, R>(key: string | undefined, plan: Plan<T, E, R>): Effect.Effect<T, E | ApiError | Full, R | Store> => Effect.gen(function* () {
    const result = yield* receipt(key, plan.op, plan.subject, plan.body, (w) => plan.change(w, key!));
    return plan.after ? yield* plan.after(result, key!) : result; });

const receipt = <T, E, R>(key: string | undefined, op: string, subject: string, body: unknown, change: (w: Writer) => Effect.Effect<T, E, R>): Effect.Effect<T, E | ApiError | Full, R | Store> => Effect.gen(function* () {
    if (!key || !/^rk_[0-9a-f]{24}$/.test(key)) return yield* apiError(400, "an Idempotency-Key from GET /v2/focus is required");
    const store = yield* Store;
    const digest = createHash("sha256").update(JSON.stringify([op, subject, body])).digest("hex");
    return yield* store.tx((w) => Effect.gen(function* () {
        const used = yield* store.get<{ op: string; digest: string; result: string }>("SELECT * FROM requests WHERE key = ?", key);
        if (used) {
          if (used.op !== op || used.digest !== digest) return yield* apiError(409, "this request key was used for a different request");
          return JSON.parse(used.result) as T;
        }
        const result = yield* change(w);
        yield* w.run("INSERT INTO requests (key, op, digest, result) VALUES (?, ?, ?, ?)", key as Clean, op as Clean, digest as Clean, json(result));
        return result; })); });
