/**
 * Problems that belong together. Several problems are often one thing seen from different places: the same release,
 * the same commit, the same words in two environments, or a design issue an agent or the owner recognised.
 *
 * - `related()` says which other problems a problem is near, and why, from stored facts alone. It claims nothing.
 * - A cause is a named group of problems. Overwatch makes one when the facts are strong on their own (two or more
 *   problems first seen within a day of one release whose evidence points at the same commit; or the same words in
 *   more than one environment of an app). An agent, an OpenCode session or the owner can make one for what code
 *   cannot see: a shared root cause or a design issue, with a title and a summary in their words.
 *
 * Connected causes share an investigation workspace. Members retain their own observations and dispositions.
 */
import { Effect, Predicate } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { apiError } from "./errors.ts";
import type { Plan } from "./inbox.ts";
import { clean } from "./redact.ts";
import { type Clean, fold, Store, type Writer, sql } from "./store.ts";

const DAY = 86_400_000, NEAR_MS = 30 * 60_000;
export type CauseOrigin = "overwatch" | "agent" | "session" | "owner";
export type CauseKind = "release" | "same_problem" | "root_cause" | "design";

interface Placed { id: string; app: string; environment: string; title: string; active: number; way: string | null; first_ms: number; deploy_seq: number | null; after_ms: number | null; suspects: string; revision: string | null }
const PLACED = `SELECT i.id, i.app, i.environment, i.title, i.active, i.way, i.first_ms, s.deploy_seq, s.after_ms, coalesce(s.suspects, '[]') AS suspects, d.revision
  FROM incidents i LEFT JOIN starts s ON s.incident = i.id LEFT JOIN deploys d ON d.seq = s.deploy_seq`;
const firstSuspect = (p: Placed) => (JSON.parse(p.suspects) as Array<{ sha: string }>)[0]?.sha ?? null;
const soon = (p: Placed) => p.deploy_seq !== null && p.after_ms !== null && p.after_ms <= DAY;

export interface Related { readonly id: string; readonly why: string }

/** The other problems of the same app that a problem is near, strongest reason first, each with the reason. */
export const related = Effect.fnUntraced(function* (incident: string) {
  const all = yield* sql.all<Placed>(`${PLACED} WHERE i.app = (SELECT app FROM incidents WHERE id = ?) AND i.reading <> 'comparison'`, incident);
  const self = all.find((p) => p.id === incident);
  if (!self) return [] as Related[];
  const out: Array<Related & { rank: number }> = [];
  for (const p of all) {
    if (p.id === incident) continue;
    const sameRelease = soon(self) && soon(p) && p.deploy_seq === self.deploy_seq, commit = firstSuspect(self);
    if (sameRelease && commit !== null && firstSuspect(p) === commit) out.push({ id: p.id, rank: 0, why: `began after the same release (${self.revision!.slice(0, 7)}), and the evidence of both points at the same commit` });
    else if (fold(p.title) === fold(self.title) && p.environment !== self.environment) out.push({ id: p.id, rank: 1, why: `the same problem, in ${p.environment}` });
    else if (sameRelease) out.push({ id: p.id, rank: 2, why: `began after the same release (${self.revision!.slice(0, 7)})` });
    else if (p.environment === self.environment && Math.abs(p.first_ms - self.first_ms) <= NEAR_MS) out.push({ id: p.id, rank: 3, why: `first seen within half an hour of this one, in ${p.environment}` });
  }
  return out.sort((a, b) => a.rank - b.rank).slice(0, 12).map(({ id, why }) => ({ id, why })); });

// ---------------------------------------------------------------- causes

const newId = () => `cause_${randomBytes(12).toString("hex")}`;
const keyId = (key: string) => `cause_${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;

const join = (w: Writer, cause: string, incidents: ReadonlyArray<string>, seq: number) =>
  Effect.forEach(incidents, (id) => w.run("INSERT OR IGNORE INTO cause_members (cause, incident, seq) VALUES (?, ?, ?)", cause as Clean, id as Clean, seq), { discard: true });

/**
 * Each pass: the causes the facts make on their own. One is made once two problems qualify and gains members as more
 * do; its identity is the fact it stands on, so it is never made twice, and one the owner dissolved stays dissolved.
 */
export const tick = Effect.gen(function* () {
  const store = yield* Store;
  const placed = yield* store.all<Placed>(`${PLACED} WHERE i.reading <> 'comparison'`);
  const found = new Map<string, { app: string; kind: CauseKind; title: string; summary: string; members: string[] }>();
  const add = (key: string, make: () => { app: string; kind: CauseKind; title: string; summary: string }, id: string) => {
    const group = found.get(key) ?? { ...make(), members: [] };
    group.members.push(id);
    found.set(key, group);
  };
  for (const p of placed) {
    const commit = soon(p) ? firstSuspect(p) : null;
    if (commit !== null)
      add(`release:${p.deploy_seq}:${commit}`, () => ({ app: p.app, kind: "release", title: `Problems that began after release ${p.revision!.slice(0, 7)}`, summary: `Each was first seen within a day of release ${p.revision!.slice(0, 7)} reaching ${p.environment}, and the evidence of each points at the same commit (${commit.slice(0, 7)}).` }), p.id);
    add(`title:${p.app}:${fold(p.title)}`, () => ({ app: p.app, kind: "same_problem", title: `The same problem in more than one environment`, summary: `«${clean(p.title, 160)}» is logged in more than one environment of ${p.app}.` }), p.id);
  }
  const existing = new Map((yield* store.all<{ id: string; n: number }>("SELECT c.id, (SELECT count(*) FROM cause_members m WHERE m.cause = c.id) AS n FROM causes c WHERE c.origin = 'overwatch'")).map((c) => [c.id, c.n]));
  const due = [...found].filter(([key, g]) => g.members.length >= 2 && (g.kind !== "same_problem" || new Set(g.members.map((id) => placed.find((p) => p.id === id)!.environment)).size >= 2) && existing.get(keyId(key)) !== g.members.length);
  if (!due.length) return;
  yield* store.tx((w) => Effect.gen(function* () {
    for (const [key, g] of due) {
      const id = keyId(key), fresh = !existing.has(id);
      const seq = yield* w.event("cause", `app:${g.app}` as Clean, { id, kind: g.kind, title: g.title, members: g.members, fresh });
      if (fresh) yield* w.run("INSERT INTO causes (id, app, title, summary, origin, kind, seq) VALUES (?, ?, ?, ?, 'overwatch', ?, ?)", id as Clean, g.app as Clean, clean(g.title, 200), clean(g.summary, 1000), g.kind as Clean, seq);
      yield* join(w, id, g.members, seq);
    }}));
});

/** Writes a cause and its members in the caller's transaction. With an `id` that already exists, only new members are added. */
export const nameCause = Effect.fnUntraced(function* (w: Writer, c: { id?: string; app: string; title: string; summary: string; origin: CauseOrigin; kind: CauseKind; incidents: ReadonlyArray<string> }) {
  const id = c.id ?? newId(), fresh = !(yield* sql.get("SELECT 1 FROM causes WHERE id = ?", id));
  const seq = yield* w.event("cause", `app:${c.app}` as Clean, { id, kind: c.kind, title: clean(c.title, 200), members: c.incidents, origin: c.origin, fresh });
  if (fresh) yield* w.run("INSERT INTO causes (id, app, title, summary, origin, kind, seq) VALUES (?, ?, ?, ?, ?, ?, ?)", id as Clean, c.app as Clean, clean(c.title, 200), clean(c.summary, 1000), c.origin as Clean, c.kind as Clean, seq);
  yield* join(w, id, c.incidents, seq);
  return id; });

/** The identity of a cause that agents declared for exactly these problems: the same set is one cause, however often it is found. */
export const agentCauseId = (incidents: ReadonlyArray<string>) => keyId(`agent:${[...incidents].sort().join(",")}`);

/** What a named cause needs, checked: a title, an optional summary, and at least two problems of one app. */
const named = Effect.fnUntraced(function* (input: { title?: unknown; summary?: unknown; kind?: unknown; incidents?: unknown }) {
  const store = yield* Store;
  if (!Predicate.isString(input.title) || !input.title.trim() || input.title.length > 200) return yield* apiError(400, "title is required (at most 200 characters)");
  if (input.summary !== undefined && (!Predicate.isString(input.summary) || input.summary.length > 1000)) return yield* apiError(400, "summary is text of at most 1,000 characters");
  const ids = Array.isArray(input.incidents) ? [...new Set(input.incidents.filter(Predicate.isString))] : [];
  if (ids.length < 2) return yield* apiError(400, "incidents lists at least two problem IDs");
  const rows = yield* store.all<{ id: string; app: string }>(`SELECT id, app FROM incidents WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids);
  if (rows.length !== ids.length) return yield* apiError(404, `no item ${ids.find((id) => !rows.some((r) => r.id === id))}`);
  if (new Set(rows.map((r) => r.app)).size > 1) return yield* apiError(400, "a cause groups problems of one app");
  const kind: CauseKind = input.kind === "design" ? "design" : "root_cause";
  return { app: rows[0]!.app, title: input.title.trim(), summary: (Predicate.isString(input.summary) ? input.summary : "").trim(), kind, incidents: ids }; });

/** A cause an OpenCode session names (`ow_group`): a root cause or a design issue that several problems of one app share. */
export const group = Effect.fn("group")(function* (input: { title: unknown; summary?: unknown; kind?: unknown; incidents: unknown }, origin: Exclude<CauseOrigin, "overwatch">) {
  const store = yield* Store, cause = yield* named(input);
  const id = yield* store.tx((w) => nameCause(w, { ...cause, origin }));
  return { id, ...cause }; });

/** POST /v2/causes: the owner groups problems under one cause, as a keyed write. */
export const ownerGroup = Effect.fn("ownerGroup")(function* (body: Record<string, unknown>) {
  const cause = yield* named(body);
  return {
    op: "group", subject: `app:${cause.app}`, body: { title: cause.title, summary: cause.summary, kind: cause.kind, incidents: cause.incidents },
    change: (w) => Effect.map(nameCause(w, { ...cause, origin: "owner" }), (id) => ({ id, ...cause })),
  } satisfies Plan<{ id: string; app: string; title: string; summary: string; kind: CauseKind; incidents: string[] }, never, Store>; });

/** POST /v2/causes/:id/dissolve: its problems are untouched, and Overwatch does not make the same cause again. */
export const dissolve = Effect.fn("dissolve")(function* (id: string) {
  const row = yield* sql.get<{ app: string }>("SELECT app FROM causes WHERE id = ? AND dissolved = 0", id);
  if (!row) return yield* apiError(404, `no cause ${id}`);
  return {
    op: "dissolve", subject: id, body: {},
    change: (w) => Effect.as(Effect.andThen(w.run("UPDATE causes SET dissolved = 1 WHERE id = ?", id as Clean), w.event("cause", `app:${row.app}` as Clean, { id, dissolved: true })), { id, dissolved: true }),
  } satisfies Plan<{ id: string; dissolved: boolean }>; });

/** The first message of an OpenCode session opened on a cause: what it is, its problems, and what to work out. */
export const causePrompt = Effect.fnUntraced(function* (id: string) {
  const cause = (yield* causes).find((c) => c.id === id);
  if (!cause) return null;
  const members = yield* sql.all<{ id: string; environment: string; title: string; active: number }>(`SELECT id, environment, title, active FROM incidents WHERE id IN (${cause.members.map(() => "?").join(",")}) ORDER BY seq`, ...cause.members);
  return [
    `Overwatch focus: a cause that ${members.length} problems of ${cause.app} share: «${cause.title}» (${cause.id}).`,
    ...(cause.summary ? [cause.summary] : []),
    "Its problems:",
    ...members.map((m) => `- ${m.id} (${m.environment}${m.active ? "" : ", quiet"}) «${m.title}»`),
    `Read each with ow_get {"id": "<problem id>"}; ow_related shows what ties them; ow_cases says what earlier investigations found. Work out whether they truly share one root cause or a design issue, and what one change would address all of them. Leave what you learn with ow_note. When you open or find a pull request, record it on each problem it fixes with ow_act {"id": "<problem id>", "action": "link", "url": "<its address>"}. Ask the owner before any way out with ow_act.`,
  ].join("\n"); });

export interface CauseView { readonly id: string; readonly app: string; readonly title: string; readonly summary: string; readonly origin: CauseOrigin; readonly kind: CauseKind; readonly seq: number; readonly members: ReadonlyArray<string>; readonly open: boolean }

/** Every cause that still stands, newest first. `open`: one of its problems is happening and not put away. */
export const causes = Effect.gen(function* () {
  const members = new Map<string, Array<{ id: string; open: boolean }>>();
  for (const m of yield* sql.all<{ cause: string; incident: string; active: number; way: string | null }>("SELECT m.cause, m.incident, i.active, i.way FROM cause_members m JOIN incidents i ON i.id = m.incident ORDER BY m.seq, m.incident"))
    members.set(m.cause, [...(members.get(m.cause) ?? []), { id: m.incident, open: m.active === 1 && m.way === null }]);
  return (yield* sql.all<{ id: string; app: string; title: string; summary: string; origin: CauseOrigin; kind: CauseKind; seq: number }>("SELECT id, app, title, summary, origin, kind, seq FROM causes WHERE dissolved = 0 ORDER BY seq DESC"))
    .map((c): CauseView => ({ ...c, members: (members.get(c.id) ?? []).map((m) => m.id), open: (members.get(c.id) ?? []).some((m) => m.open) }))
    .filter((c) => c.members.length >= 2); });
