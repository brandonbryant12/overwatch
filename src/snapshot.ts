/**
 * The snapshot: everything `status`, the change stream and (later) the page show, computed by the server.
 *
 * Health is the least-known reading. An environment is signed out if a source's sign-in failed; stale if any expected
 * reading has never succeeded or is older than three polling intervals (by the wall clock or, while the process
 * lives, the monotonic clock, so it ages even while a read hangs); partial if a source is failing, a reading is
 * failed, missing, capped or cut, or collection is paused; needs a look (attention) if an error is open; and only then
 * quiet. With no expected reading at all it can never be quiet.
 */
import { Effect } from "effect";
import { commits, comparisons, forecasts } from "./outlook.ts";
import { AppConfig, LIMITS, policyFor } from "./config.ts";
import { clock } from "./clock.ts";
import { approvalKey } from "./trial.ts";
import { inbox, rows as incidentRows, turns } from "./inbox.ts";
import { causes as sharedCauses } from "./causes.ts";
import { knowledge } from "./notes.ts";
import { releaseSummaries } from "./releases.ts";
import { pendingReviews } from "./investigation-review.ts";
import { subjectsOf, workGroups } from "./workgroups.ts";
import { review } from "./review.ts";
import { Store, sql } from "./store.ts";
import type { ProviderTime } from "./parse.ts";

/** What the snapshot reads from a running collector: whether collection is paused, and when a reading last succeeded. */
export interface CollectorView {
  readonly paused: string | null;
  readonly okAtMono: (source: string, reading: string) => number | undefined;
}

export type Health = "quiet" | "attention" | "partial" | "stale" | "signed_out";

interface SourceRow { id: string; checkpoint_ms: number | null; failure: string | null; streak: number; next_ms: number | null; suspended: number; endpoint: string | null; fix: string | null }

export const snapshot = Effect.fn("snapshot")(function* (collector: CollectorView | null, live: boolean) {
  const store = yield* Store;
  const config = yield* AppConfig;
  const now = clock.now(), mono = clock.mono();
  const rows = new Map((yield* store.all<SourceRow>("SELECT * FROM sources")).map((r) => [r.id, r]));
  const readings = new Map(
    (yield* store.all<{ source: string; reading: string; state: string; ok_ms: ProviderTime | null }>("SELECT source, reading, state, ok_ms FROM readings")).map((r) => [`${r.source}|${r.reading}`, r]));
  const errors = new Set((yield* store.all<{ place: string }>("SELECT DISTINCT app || '/' || environment AS place FROM incidents WHERE severity = 'error' AND active = 1")).map((r) => r.place));

  const environments = config.watchers.map((w) => {
    const limit = LIMITS.freshIntervals * w.everyMs;
    let health: Health = "quiet";
    const worse = (h: Health) => {
      const order: Health[] = ["quiet", "attention", "partial", "stale", "signed_out"];
      if (order.indexOf(h) > order.indexOf(health)) health = h;
    };
    if (w.sources.every((s) => s.readings.length === 0)) worse("stale");
    if (errors.has(`${w.app}/${w.environment}`)) worse("attention");
    if (collector?.paused) worse("partial");
    // Each expected reading with when it was last measured (by the older-looking clock, as of atMs): a viewer ages
    // these on its own clock, so a live connection never certifies a measurement that has since gone old.
    const measured: Array<{ source: string; reading: string; state: string | null; okMs: number | null }> = [];
    for (const s of w.sources) {
      const row = rows.get(s.id);
      if (row?.failure === "signin") worse("signed_out");
      else if (row?.failure) worse("partial");
      for (const reading of s.readings) {
        const r = readings.get(`${s.id}|${reading}`);
        const okMono = collector?.okAtMono(s.id, reading);
        const age = r?.ok_ms == null ? Infinity : Math.max(now - r.ok_ms, okMono === undefined ? 0 : mono - okMono);
        measured.push({ source: s.id, reading, state: r?.state ?? null, okMs: Number.isFinite(age) ? now - age : null });
        if (age > limit) worse("stale");
        else if (r!.state !== "ok") worse("partial");
      }}
    return {
      app: w.app, environment: w.environment, subject: `env:${w.app}/${w.environment}`, health, readings: measured, freshForMs: limit,
      excluded: w.sources.flatMap((s) => s.excluded.map((r) => `${s.name}:${r}`)),
      policy: { ...policyFor(config, w.app, w.environment), databases: config.databases.filter((d) => d.app === w.app && d.environment === w.environment).map((d) => d.name) }, }; });

  const sources = config.sources.map((s) => {
    const r = rows.get(s.id);
    return { id: s.id, subject: `src:${s.id}`, app: s.app, environment: s.environment, kind: s.kind, checkpointMs: r?.checkpoint_ms ?? null, failure: r?.failure ?? null, streak: r?.streak ?? 0, nextMs: r?.next_ms ?? null, suspended: r?.suspended === 1, fix: r?.failure ? r.fix : null }; });

  // One cause per failure; everything unreachable at once, across several independent endpoints, is one: offline.
  const failing = config.sources.filter((s) => rows.get(s.id)?.failure);
  const endpoints = new Set(failing.map((s) => rows.get(s.id)!.endpoint));
  const offline = failing.length >= 2 && failing.length === config.sources.length && endpoints.size >= 2 && failing.every((s) => rows.get(s.id)!.failure === "unreachable");
  const causes = offline
    ? [{ id: "offline", kind: "offline", sources: failing.map((s) => s.id) }]
    : failing.map((s) => ({ id: s.id, kind: rows.get(s.id)!.failure!, sources: [s.id], fix: rows.get(s.id)!.fix }));

  const coverage = (yield* store.all<{ source: string; reading: string; from_ms: number; to_ms: number; state: string; missed: number | null }>(
    `SELECT source, reading, from_ms, to_ms, state, missed FROM coverage
       WHERE id IN (SELECT max(id) FROM coverage GROUP BY source, reading)
          OR id IN (SELECT id FROM coverage WHERE state IN ('gap', 'capped') ORDER BY id DESC LIMIT 100)
       ORDER BY id`,
  )).map((c) => ({ source: c.source, reading: c.reading, fromMs: c.from_ms, toMs: c.to_ms, state: c.state, missed: c.missed }));

  const summaries = yield* releaseSummaries;
  const groups = yield* workGroups;
  return {
    version: 2, seq: yield* store.seq, atMs: now, live, pid: live ? process.pid : null, paused: collector?.paused ?? null,
    pausedFix: collector?.paused === "disk"
      ? `Free disk space (collection needs ${LIMITS.freeFloorBytes / 1024 ** 2} MiB free) or move dataDir to a larger disk; the database is kept under ${LIMITS.databaseBudgetBytes / 1024 ** 3} GiB by dropping old history, never evidence a finding cites`
      : null,
    automation: (yield* store.meta(approvalKey(config))) === "on",
    environments, sources, incidents: yield* incidentRows, inbox: yield* inbox, coverage,
    metrics: (yield* store.all<{ source: string; name: string; value: number; at_ms: number; breach: number }>("SELECT * FROM metrics ORDER BY source, name")).map((m) => ({ source: m.source, name: m.name, value: m.value, atMs: m.at_ms, breach: m.breach === 1 })),
    deploys: (yield* store.all<{ app: string; environment: string; revision: string; previous: string | null; seq: number; atMs: number | null }>(`SELECT d.app, d.environment, d.revision, d.previous, d.seq, coalesce(r.by_ms, e.at_ms) AS atMs
      FROM deploys d LEFT JOIN rollouts r ON r.seq = d.seq LEFT JOIN events e ON e.seq = d.seq ORDER BY d.seq`)).map((d) => ({ ...d, release: summaries.get(d.seq) ?? null })),
    outlook: { forecasts: yield* forecasts, comparisons: yield* comparisons, commits: yield* commits },
    // Problems that belong together, and what is kept from earlier work (its notes and past investigations).
    pendingReviews: yield* pendingReviews, workGroups: groups,
    review: yield* review,
    sharedCauses: yield* Effect.forEach(yield* sharedCauses, (c) => Effect.gen(function* () {
      const group = groups.find((g) => g.causes.includes(c.id));
      const asked = yield* turns("subject", group ? subjectsOf(group) : `cause:${c.id}`);
      return { ...c, turns: asked };
    })), knowledge: yield* knowledge,
    causes, fixes: yield* latestFixes,
    // Real work at the top; the trial's calibration work in its own namespace.
    jobs: yield* jobs(false), findings: yield* findings(false), trial: { jobs: yield* jobs(true), findings: yield* findings(true) }, }; });

const latestFixes = Effect.map(
  sql.all<{ id: string; incident: string; state: string; seq: number; pr_url: string | null }>(
    `SELECT f.id, f.incident, f.state, f.seq, json_extract(f.data, '$.pr.url') AS pr_url FROM fixes f
     WHERE f.id = (SELECT k.id FROM fixes k WHERE k.incident = f.incident ORDER BY k.seq DESC, k.rowid DESC LIMIT 1) ORDER BY f.seq, f.id`),
  (rows) => rows.map((f) => ({ id: f.id, incident: f.incident, state: f.state, seq: f.seq, prUrl: f.pr_url })));

const jobs = Effect.fnUntraced(function* (trial: boolean) {
  return (yield* sql.all<{ id: string; state: string; session_id: string | null; kind: string; subject: string; reason: string | null; verdict: string | null; seq: number }>(
      `SELECT j.id, j.state, j.kind, j.subject, j.reason, j.created_seq AS seq, json_extract(j.result, '$.verdict') AS verdict,
         (SELECT session_id FROM runs r WHERE r.job_id = j.id ORDER BY attempt DESC LIMIT 1) AS session_id
       FROM jobs j WHERE (j.kind = 'trial') = ? AND j.subject NOT LIKE 'bench:%' ORDER BY j.created_seq, j.id`, trial ? 1 : 0,
    )).map((j) => ({ id: j.id, kind: j.kind, subject: j.subject, state: j.state, sessionId: j.session_id, reason: j.reason, verdict: j.verdict, seq: j.seq })); });

const findings = Effect.fnUntraced(function* (trial: boolean) {
  return (yield* sql.all<{ id: string; verdict: string; claims: string; code: string }>(
      "SELECT f.id, f.verdict, f.claims, f.code FROM findings f JOIN runs r ON r.id = f.run_id JOIN jobs j ON j.id = r.job_id WHERE (j.kind = 'trial') = ? AND j.subject NOT LIKE 'bench:%' ORDER BY f.rowid",
      trial ? 1 : 0,
    )).map((f) => ({ id: f.id, verdict: f.verdict, claims: JSON.parse(f.claims), code: JSON.parse(f.code) })); });

export type Snapshot = Effect.Success<ReturnType<typeof snapshot>>;
