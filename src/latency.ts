/**
 * Before and after a release. Half an hour after a rollout, each endpoint's latency and errors in that half hour are
 * set against the hour before it, from Datadog's own aggregation of the environment's spans. An endpoint that got
 * clearly slower, or began failing, becomes a problem that says so in numbers and is placed after that release like
 * any other problem, so the release's commits are its suspects.
 *
 * Nothing is guessed. Both windows need enough spans to mean something; an answer Datadog did not complete is not an
 * answer; and a comparison that cannot be made is recorded as unknown with the reason. A problem opened here is
 * looked at again once a day against the same baseline: it goes quiet when the endpoint is back near it, and is
 * counted again while it is not.
 */
import { Effect } from "effect";
import { AppConfig, LIMITS, type Source } from "./config.ts";
import { clock } from "./clock.ts";
import { spanStats, type SpanStat } from "./datadog.ts";
import { afterChange, announce, groupNow, hourly } from "./inbox.ts";
import { sha } from "./parse.ts";
import { clean, errorText } from "./redact.ts";
import { type Clean, Store, sql } from "./store.ts";

const MINUTE = 60_000, DAY = 86_400_000;

export interface Change { readonly resource: string; readonly before: SpanStat; readonly after: SpanStat; readonly kind: "slower" | "failing" }

/**
 * The endpoints that got clearly worse, worst first. Slower: at least `latencyMinSpans` spans on both sides, and a
 * 95th percentile at least half again as long and at least 100 ms longer. Failing: at least five errors after, at
 * least 2% of its spans, and at least twice the share it had before.
 */
export function worsened(before: ReadonlyArray<SpanStat>, after: ReadonlyArray<SpanStat>): Change[] {
  const was = new Map(before.map((s) => [s.resource, s]));
  const out: Array<Change & { score: number }> = [];
  for (const a of after) {
    const b = was.get(a.resource);
    if (!b || b.count < LIMITS.latencyMinSpans || a.count < LIMITS.latencyMinSpans) continue;
    if (b.p95Ms !== null && a.p95Ms !== null && a.p95Ms >= b.p95Ms * 1.5 && a.p95Ms - b.p95Ms >= 100) {
      out.push({ resource: a.resource, before: b, after: a, kind: "slower", score: a.p95Ms / Math.max(1, b.p95Ms) });
      continue;
    }
    const share = (s: SpanStat) => (s.errors ?? 0) / s.count;
    if (a.errors !== null && b.errors !== null && a.errors >= 5 && share(a) >= 0.02 && share(a) >= 2 * share(b))
      out.push({ resource: a.resource, before: b, after: a, kind: "failing", score: share(a) * 100 });
  }
  return out.sort((x, y) => y.score - x.score).map(({ score: _, ...c }) => c);
}

const percent = (s: SpanStat) => `${(((s.errors ?? 0) / s.count) * 100).toFixed(1)}%`;
/** A change as the problem's title: what got worse, since which release, in numbers. */
export const changeTitle = (c: Change, revision: string) =>
  c.kind === "slower"
    ? `${clean(c.resource, 120)} is slower since release ${revision.slice(0, 12)}: p95 ${Math.round(c.before.p95Ms!)} ms → ${Math.round(c.after.p95Ms!)} ms`
    : `${clean(c.resource, 120)} fails more since release ${revision.slice(0, 12)}: ${percent(c.before)} → ${percent(c.after)} of requests`;

const incidentId = (source: Source, revision: string, resource: string) => `inc_${sha(source.id, "latency", revision, resource).slice(0, 32)}`;
const datadogOf = (sources: ReadonlyArray<Source>, app: string, environment: string) => sources.find((s) => s.app === app && s.environment === environment && s.kind === "datadog");
const spansQuery = (source: Source) => source.spans?.query ?? source.query ?? "*";

const ask = (source: Source, from: number, to: number) =>
  spanStats(source, spansQuery(source), from, to, 50).pipe(
    Effect.map((stats) => (stats === null ? { stats: null, reason: "Datadog's reply was not a complete answer" } : { stats, reason: null as string | null })),
    Effect.catchTag("HttpFailure", (e) => Effect.succeed({ stats: null, reason: errorText(e.message, 200) as string })));

interface Due { seq: number; app: string; environment: string; revision: string; by_ms: number; tries: number | null }

/** Each pass: releases whose half hour has passed are compared, once. One Datadog could not answer for is tried again, then given up as unknown. */
const compare = Effect.gen(function* () {
  const store = yield* Store, config = yield* AppConfig, now = clock.now();
  if (!config.sources.some((s) => s.kind === "datadog")) return;
  const due = yield* store.all<Due>(
    `SELECT d.seq, d.app, d.environment, d.revision, o.by_ms, c.tries FROM deploys d JOIN rollouts o ON o.seq = d.seq LEFT JOIN release_checks c ON c.seq = d.seq
     WHERE d.previous IS NOT NULL AND o.by_ms <= ? AND o.by_ms >= ? AND (c.seq IS NULL OR (c.state = 'waiting' AND c.checked_ms <= ?)) ORDER BY d.seq DESC LIMIT 2`,
    now - LIMITS.latencyAfterMs, now - DAY, now - LIMITS.releaseRetryMs);
  for (const d of due) {
    const source = datadogOf(config.sources, d.app, d.environment);
    if (!source) {
      yield* store.tx((w) => w.run("INSERT OR REPLACE INTO release_checks (seq, state, reason, checked_ms, tries) VALUES (?, 'unknown', 'no Datadog source reads this environment', ?, 1)", d.seq, now));
      continue;
    }
    // The hour before the rollout against the half hour after it, leaving out the first minutes while pods change over.
    const before = yield* ask(source, d.by_ms - LIMITS.latencyBeforeMs, d.by_ms);
    const after = before.stats ? yield* ask(source, d.by_ms + LIMITS.latencySettleMs, d.by_ms + LIMITS.latencyAfterMs) : { stats: null, reason: before.reason };
    const tries = (d.tries ?? 0) + 1;
    if (!before.stats || !after.stats) {
      const gaveUp = tries >= 3;
      yield* store.tx((w) => w.run("INSERT OR REPLACE INTO release_checks (seq, state, reason, checked_ms, tries) VALUES (?, ?, ?, ?, ?)", d.seq, (gaveUp ? "unknown" : "waiting") as Clean, clean(after.reason ?? "no answer", 300), now, tries));
      continue;
    }
    const changes = worsened(before.stats, after.stats).slice(0, LIMITS.latencyProblemsPerRelease);
    const measured = before.stats.filter((b) => after.stats!.some((a) => a.resource === b.resource)).length;
    yield* store.tx((w) => Effect.gen(function* () {
      yield* w.run("INSERT OR REPLACE INTO release_checks (seq, state, reason, checked_ms, tries) VALUES (?, 'measured', ?, ?, ?)", d.seq, (measured ? null : "no endpoint had spans both before and after") as Clean | null, now, tries);
      for (const c of changes) {
        const id = incidentId(source, d.revision, c.resource), title = changeTitle(c, d.revision), seq = yield* w.next(), group = yield* groupNow(id);
        yield* w.run("INSERT OR REPLACE INTO release_latency (seq, resource, kind, incident, before_count, before_p50, before_p95, before_errors, after_count, after_p50, after_p95, after_errors) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          d.seq, clean(c.resource, 300), c.kind as Clean, id as Clean, c.before.count, c.before.p50Ms, c.before.p95Ms, c.before.errors, c.after.count, c.after.p50Ms, c.after.p95Ms, c.after.errors);
        yield* w.event("incident", id as Clean, { latency: c.kind, deploySeq: d.seq, revision: d.revision, resource: clean(c.resource, 300) });
        // First seen when the release took effect: it is placed after that release, and its commits are its suspects.
        const inserted = yield* w.run(`INSERT OR IGNORE INTO incidents (id, app, environment, source, title, severity, count, exact, first_ms, last_ms, seq, reading, active, streak, first_seq)
          VALUES (?, ?, ?, ?, ?, 'warn', 1, 1, ?, ?, ?, 'latency', 1, 0, ?)`, id as Clean, d.app as Clean, d.environment as Clean, source.id as Clean, clean(title, 400), d.by_ms + LIMITS.latencySettleMs, d.by_ms + LIMITS.latencyAfterMs, seq, seq);
        if (!inserted.changes) continue;
        yield* w.run("INSERT OR IGNORE INTO onsets (incident, at_ms) VALUES (?, ?)", id as Clean, d.by_ms + LIMITS.latencySettleMs);
        yield* w.run("INSERT INTO lines (incident, source, at_ms, text) VALUES (?, ?, ?, ?)", id as Clean, source.name as Clean, d.by_ms + LIMITS.latencyAfterMs,
          clean(`${c.resource}: in the hour before ${d.revision.slice(0, 12)}, ${c.before.count} spans, median ${c.before.p50Ms ?? "?"} ms, p95 ${c.before.p95Ms ?? "?"} ms, ${c.before.errors ?? "?"} errors; in the half hour after, ${c.after.count} spans, median ${c.after.p50Ms ?? "?"} ms, p95 ${c.after.p95Ms ?? "?"} ms, ${c.after.errors ?? "?"} errors`, 1000));
        yield* hourly(w, id, d.by_ms + LIMITS.latencyAfterMs);
        yield* afterChange(w, id, undefined, 1, seq);
        yield* announce(w, id, group, seq);
      }}));
  }});

/**
 * Once a day for each open problem this module made: the endpoint's last hour against the baseline it was opened on.
 * Back within a fifth of the baseline (and no longer failing), it goes quiet; still worse, it is counted once more.
 */
const recheck = Effect.gen(function* () {
  const store = yield* Store, config = yield* AppConfig, now = clock.now();
  const open = yield* store.all<{ incident: string; resource: string; kind: string; before_p95: number | null; before_errors: number | null; before_count: number; app: string; environment: string; checked_ms: number | null }>(
    `SELECT l.incident, l.resource, l.kind, l.before_p95, l.before_errors, l.before_count, i.app, i.environment, l.checked_ms FROM release_latency l JOIN incidents i ON i.id = l.incident
     WHERE i.active = 1 AND i.last_ms <= ? AND (l.checked_ms IS NULL OR l.checked_ms <= ?) LIMIT 3`, now - DAY, now - DAY);
  for (const o of open) {
    const source = datadogOf(config.sources, o.app, o.environment);
    const answer = source ? yield* ask(source, now - LIMITS.latencyBeforeMs, now) : { stats: null, reason: "no Datadog source" };
    const stat = answer.stats?.find((s) => s.resource === o.resource);
    yield* store.tx((w) => Effect.gen(function* () {
      yield* w.run("UPDATE release_latency SET checked_ms = ? WHERE incident = ?", now, o.incident as Clean);
      // Not enough spans to say, or no answer: nothing is concluded, and it is asked again tomorrow.
      if (!stat || stat.count < LIMITS.latencyMinSpans) return;
      const still = o.kind === "slower"
        ? stat.p95Ms !== null && o.before_p95 !== null && stat.p95Ms > o.before_p95 * 1.2
        : (stat.errors ?? 0) / stat.count > Math.max(0.01, (2 * (o.before_errors ?? 0)) / Math.max(1, o.before_count));
      if (still) {
        const seq = yield* w.event("slice", o.incident as Clean, { latency: "recheck", p95Ms: stat.p95Ms, errors: stat.errors, count: stat.count });
        yield* w.run("UPDATE incidents SET count = count + 1, last_ms = ?, seq = ? WHERE id = ?", now, seq, o.incident as Clean);
        yield* hourly(w, o.incident, now);
        yield* afterChange(w, o.incident, { severity: "warn", active: 1 }, 1, seq);
      } else {
        yield* w.event("quieted", o.incident as Clean, { reason: `back near what it was before the release (p95 ${stat.p95Ms ?? "?"} ms, ${stat.errors ?? "?"} errors in ${stat.count} spans over the last hour)` });
        yield* w.run("UPDATE incidents SET active = 0 WHERE id = ?", o.incident as Clean);
      }}));
  }});

/** One scheduler pass of this module's work. */
export const tick = Effect.gen(function* () {
  yield* compare;
  yield* recheck; });

export interface LatencyView { readonly resource: string; readonly kind: string; readonly incident: string; readonly beforeP95: number | null; readonly afterP95: number | null; readonly beforeCount: number; readonly afterCount: number; readonly beforeErrors: number | null; readonly afterErrors: number | null }

/** What got worse after each release, by deployment seq, for the snapshot and the item detail. */
export const latencyBySeq = Effect.gen(function* () {
  const out = new Map<number, LatencyView[]>();
  for (const r of yield* sql.all<{ seq: number; resource: string; kind: string; incident: string; before_p95: number | null; after_p95: number | null; before_count: number; after_count: number; before_errors: number | null; after_errors: number | null }>("SELECT * FROM release_latency ORDER BY seq, resource"))
    out.set(r.seq, [...(out.get(r.seq) ?? []), { resource: r.resource, kind: r.kind, incident: r.incident, beforeP95: r.before_p95, afterP95: r.after_p95, beforeCount: r.before_count, afterCount: r.after_count, beforeErrors: r.before_errors, afterErrors: r.after_errors }]);
  return out; });

/** Whether each release's before-and-after was measured, could not be, or is still to come. */
export const checksBySeq = Effect.map(sql.all<{ seq: number; state: string; reason: string | null }>("SELECT seq, state, reason FROM release_checks"), (rows) => new Map(rows.map((r) => [r.seq, { state: r.state, reason: r.reason }])));
