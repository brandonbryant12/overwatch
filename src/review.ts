/**
 * What is worth improving, from what is stored: the patterns across problems that no single problem shows. It is
 * computed when asked, from the last week (the last month for files), so it is always current and needs no schedule.
 *
 * - problems that keep coming back (returned twice or more, or seen on three or more days);
 * - files that more than one problem's suspect commit changed;
 * - releases that problems were first seen after;
 * - fixes that did not hold, or are merged and still not running a day later;
 * - endpoints still slower or failing more than before their release.
 *
 * It claims no cause: each line is a count of stored facts, with the problems behind it.
 */
import { Effect } from "effect";
import { clock } from "./clock.ts";
import { HOUR } from "./inbox.ts";
import { sql } from "./store.ts";

const DAY = 86_400_000;

export interface Review {
  readonly recurring: ReadonlyArray<{ readonly id: string; readonly app: string; readonly environment: string; readonly title: string; readonly returns: number; readonly days: number }>;
  readonly files: ReadonlyArray<{ readonly app: string; readonly path: string; readonly problems: ReadonlyArray<string> }>;
  readonly releases: ReadonlyArray<{ readonly seq: number; readonly app: string; readonly environment: string; readonly revision: string; readonly atMs: number | null; readonly problems: ReadonlyArray<string> }>;
  readonly fixes: ReadonlyArray<{ readonly incident: string; readonly url: string; readonly number: number; readonly title: string | null; readonly state: "did_not_hold" | "not_released" }>;
  readonly slower: ReadonlyArray<{ readonly incident: string; readonly resource: string; readonly kind: string; readonly beforeP95: number | null; readonly afterP95: number | null; readonly revision: string }>;
}

/** GET /v2/review, and `ow_review`: the patterns of the last week, most telling first within each kind. */
export const review = Effect.gen(function* () {
  const now = clock.now(), week = now - 7 * DAY, month = now - 30 * DAY;
  const returns = new Map((yield* sql.all<{ subject: string; n: number }>("SELECT subject, count(*) AS n FROM events WHERE kind = 'returned' AND at_ms >= ? GROUP BY subject", week)).map((r) => [r.subject, r.n]));
  const days = new Map((yield* sql.all<{ incident: string; d: number }>("SELECT incident, count(DISTINCT hour / 24) AS d FROM hourly WHERE hour >= ? GROUP BY incident", Math.floor(week / HOUR))).map((r) => [r.incident, r.d]));
  const again = [...new Set([...returns.keys(), ...days.keys()])].filter((id) => (returns.get(id) ?? 0) >= 2 || (days.get(id) ?? 0) >= 3);
  const recurring = again.length
    ? (yield* sql.all<{ id: string; app: string; environment: string; title: string }>(`SELECT id, app, environment, title FROM incidents WHERE id IN (${again.map(() => "?").join(",")}) AND way IS NULL`, ...again))
        .map((i) => ({ ...i, returns: returns.get(i.id) ?? 0, days: days.get(i.id) ?? 0 })).sort((a, b) => b.returns - a.returns || b.days - a.days).slice(0, 10)
    : [];

  // Files that the suspect commits of more than one problem changed.
  const byFile = new Map<string, { app: string; path: string; problems: Set<string> }>();
  for (const s of yield* sql.all<{ incident: string; app: string; deploy_seq: number; suspects: string }>("SELECT s.incident, i.app, s.deploy_seq, s.suspects FROM starts s JOIN incidents i ON i.id = s.incident WHERE s.deploy_seq IS NOT NULL AND s.onset_ms >= ? AND s.suspects <> '[]'", month)) {
    const shas = (JSON.parse(s.suspects) as Array<{ sha: string }>).map((x) => x.sha);
    for (const c of yield* sql.all<{ paths: string }>(`SELECT paths FROM release_commits WHERE seq = ? AND sha IN (${shas.map(() => "?").join(",")})`, s.deploy_seq, ...shas))
      for (const path of JSON.parse(c.paths) as string[]) {
        const entry = byFile.get(`${s.app}\n${path}`) ?? { app: s.app, path, problems: new Set<string>() };
        entry.problems.add(s.incident);
        byFile.set(`${s.app}\n${path}`, entry);
      }
  }
  const files = [...byFile.values()].filter((f) => f.problems.size >= 2).sort((a, b) => b.problems.size - a.problems.size).slice(0, 8).map((f) => ({ app: f.app, path: f.path, problems: [...f.problems] }));

  const after = new Map<number, string[]>();
  for (const s of yield* sql.all<{ deploy_seq: number; incident: string }>("SELECT deploy_seq, incident FROM starts WHERE deploy_seq IS NOT NULL AND after_ms IS NOT NULL AND after_ms <= ? AND onset_ms >= ? ORDER BY onset_ms", DAY, week))
    after.set(s.deploy_seq, [...(after.get(s.deploy_seq) ?? []), s.incident]);
  const releases = after.size
    ? (yield* sql.all<{ seq: number; app: string; environment: string; revision: string; at_ms: number | null }>(
        `SELECT d.seq, d.app, d.environment, d.revision, (SELECT by_ms FROM rollouts o WHERE o.seq = d.seq) AS at_ms FROM deploys d WHERE d.seq IN (${[...after.keys()].map(() => "?").join(",")}) ORDER BY d.seq DESC`, ...after.keys()))
        .map((d) => ({ seq: d.seq, app: d.app, environment: d.environment, revision: d.revision, atMs: d.at_ms, problems: after.get(d.seq)! }))
    : [];

  const fixes = (yield* sql.all<{ incident: string; url: string; number: number; title: string | null; outcome: string | null; merged_ms: number | null }>(
    `SELECT l.incident, l.url, p.number, p.title, l.outcome, p.merged_ms FROM links l JOIN pulls p ON p.url = l.url
     WHERE l.outcome = 'recurred' OR (p.state = 'merged' AND l.shipped_seq IS NULL AND p.merged_ms IS NOT NULL AND p.merged_ms <= ?) ORDER BY l.seq DESC LIMIT 10`, now - DAY))
    .map((f) => ({ incident: f.incident, url: f.url, number: f.number, title: f.title, state: f.outcome === "recurred" ? ("did_not_hold" as const) : ("not_released" as const) }));

  const slower = (yield* sql.all<{ incident: string; resource: string; kind: string; before_p95: number | null; after_p95: number | null; revision: string }>(
    "SELECT l.incident, l.resource, l.kind, l.before_p95, l.after_p95, d.revision FROM release_latency l JOIN incidents i ON i.id = l.incident JOIN deploys d ON d.seq = l.seq WHERE i.active = 1 AND i.way IS NULL ORDER BY l.seq DESC LIMIT 10"))
    .map((l) => ({ incident: l.incident, resource: l.resource, kind: l.kind, beforeP95: l.before_p95, afterP95: l.after_p95, revision: l.revision }));

  return { recurring, files, releases, fixes, slower } satisfies Review; });
