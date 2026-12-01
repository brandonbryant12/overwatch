/**
 * What Overwatch knows about an app from having looked before: notes, and the record of past investigations.
 *
 * A note is one thing worth knowing next time, kept with who said it:
 * - `owner`: context the owner gave on a problem ("we changed the carrier last week"), for every agent that looks at
 *   that problem afterwards;
 * - `agent`: a lesson a finding carried (a check that paid off, a dead end), kept only from readings that agreed with
 *   the adjudicated verdict;
 * - `session`: a note an OpenCode session of the owner's left with `ow_note`;
 * - `overwatch`: an outcome code observed, such as whether a shipped fix held.
 *
 * A case is a finished investigation told in a few fields (what it was, the verdict, the cause, what was ruled out,
 * the release it started after, what became of its fix). Cases are read from what is already stored; nothing is
 * copied. Both go into the frozen inputs of the next investigation of the same app, as data to weigh.
 *
 * Corrections (the playbook) stay the owner's authoritative guidance; a forgotten note is kept but no longer read.
 */
import { Effect, Predicate } from "effect";
import { AppConfig } from "./config.ts";
import { clock } from "./clock.ts";
import { apiError } from "./errors.ts";
import type { Plan } from "./inbox.ts";
import { groupFor, leadOf } from "./workgroups.ts";
import { clean } from "./redact.ts";
import { type Clean, fold, Store, type Writer, sql } from "./store.ts";

export type NoteOrigin = "owner" | "agent" | "session" | "overwatch";
export type NoteKind = "context" | "lesson" | "outcome";
export interface Note { readonly seq: number; readonly app: string; readonly incident: string | null; readonly origin: NoteOrigin; readonly kind: NoteKind; readonly text: string; readonly jobId: string | null; readonly atMs: number }

interface NoteRow { seq: number; app: string; incident: string | null; origin: NoteOrigin; kind: NoteKind; text: string; job_id: string | null; at_ms: number }
const noteOf = (r: NoteRow): Note => ({ seq: r.seq, app: r.app, incident: r.incident, origin: r.origin, kind: r.kind, text: r.text, jobId: r.job_id, atMs: r.at_ms });

export const NOTE_MAX = 1000;

/** Writes one note in the caller's transaction, unless the same words are already kept for the same app and problem. */
export const addNote = Effect.fnUntraced(function* (w: Writer, note: { app: string; incident?: string | null; origin: NoteOrigin; kind: NoteKind; text: string; jobId?: string | null }) {
  const text = clean(note.text.trim().replace(/\s+/g, " "), NOTE_MAX), incident = note.incident ?? null;
  if (!text) return null;
  const same = yield* sql.get<{ seq: number }>("SELECT seq FROM notes WHERE app = ? AND coalesce(incident, '') = ? AND text = ? AND forgotten = 0", note.app, incident ?? "", text);
  if (same) return same.seq;
  const seq = yield* w.event("noted", (incident ?? `app:${note.app}`) as Clean, { app: note.app, origin: note.origin, kind: note.kind, text });
  yield* w.run("INSERT INTO notes (seq, app, incident, origin, kind, text, job_id, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", seq, note.app as Clean, incident as Clean | null, note.origin as Clean, note.kind as Clean, text, (note.jobId ?? null) as Clean | null, clock.now());
  return seq; });

/** The owner's or a session's note, from the API or a tool: about a problem, or about an app as a whole. */
export const note = Effect.fn("note")(function* (input: { app?: unknown; incident?: unknown; text: unknown }, origin: "owner" | "session") {
  const store = yield* Store, config = yield* AppConfig;
  if (!Predicate.isString(input.text) || !input.text.trim() || input.text.length > NOTE_MAX) return yield* apiError(400, `text is required (at most ${NOTE_MAX.toLocaleString("en-US")} characters)`);
  const inc = Predicate.isString(input.incident) ? yield* store.get<{ id: string; app: string }>("SELECT id, app FROM incidents WHERE id = ?", input.incident) : undefined;
  if (input.incident !== undefined && input.incident !== null && !inc) return yield* apiError(404, `no item ${String(input.incident)}`);
  const app = inc?.app ?? (Predicate.isString(input.app) ? input.app : "");
  if (!(app in config.apps)) return yield* apiError(inc ? 400 : 404, app ? `unknown app ${app}` : "name a problem (incident) or an app");
  const text = input.text;
  return yield* store.tx((w) => Effect.gen(function* () {
    const incident = inc ? yield* leadOf(inc.id) : null;
    const seq = yield* addNote(w, { app, incident, origin, kind: origin === "owner" && inc ? "context" : "lesson", text });
    return { seq, app, incident };
  })); });

/** POST /v2/notes: the owner's note about a problem (`incident`) or an app, as a keyed write. */
export const ownerNote = Effect.fn("ownerNote")(function* (body: Record<string, unknown>) {
  const config = yield* AppConfig;
  if (!Predicate.isString(body.text) || !body.text.trim() || body.text.length > NOTE_MAX) return yield* apiError(400, `text is required (at most ${NOTE_MAX.toLocaleString("en-US")} characters)`);
  const inc = Predicate.isString(body.incident) ? yield* sql.get<{ id: string; app: string }>("SELECT id, app FROM incidents WHERE id = ?", body.incident) : undefined;
  if (body.incident != null && !inc) return yield* apiError(404, `no item ${String(body.incident)}`);
  const app = inc?.app ?? (Predicate.isString(body.app) ? body.app : ""), text = body.text;
  if (!(app in config.apps)) return yield* apiError(400, "name a problem (incident) or a watched app");
  return {
    op: "note", subject: inc?.id ?? `app:${app}`, body: { text },
    change: (w) => Effect.gen(function* () {
      const incident = inc ? yield* leadOf(inc.id) : null;
      const seq = yield* addNote(w, { app, incident, origin: "owner", kind: inc ? "context" : "lesson", text });
      return { seq, app, incident };
    }),
  } satisfies Plan<{ seq: number | null; app: string; incident: string | null }, never, Store>; });

/** POST /v2/notes/:seq/forget: the owner forgets a note. It stays in the record and is no longer read by anyone. */
export const forget = Effect.fn("forget")(function* (seq: number) {
  const row = Number.isSafeInteger(seq) ? yield* sql.get<{ app: string; incident: string | null }>("SELECT app, incident FROM notes WHERE seq = ? AND forgotten = 0", seq) : undefined;
  if (!row) return yield* apiError(404, `no note ${seq}`);
  return {
    op: "forget", subject: `note:${seq}`, body: {},
    change: (w) => Effect.as(Effect.andThen(w.run("UPDATE notes SET forgotten = 1 WHERE seq = ?", seq), w.event("forgotten", (row.incident ?? `app:${row.app}`) as Clean, { note: seq })), { seq, forgotten: true }),
  } satisfies Plan<{ seq: number; forgotten: boolean }>; });

/** The notes kept for an app, newest first; with `incident`, that problem's own notes come first. */
export const notesOf = Effect.fnUntraced(function* (app: string | null, incident: string | null = null, limit = 40) {
  const rows = yield* sql.all<NoteRow>(
    "SELECT * FROM notes WHERE forgotten = 0 AND (? IS NULL OR app = ?) ORDER BY (incident IS NOT NULL AND incident = ?) DESC, seq DESC LIMIT ?",
    app, app, incident ?? "", limit);
  return rows.map(noteOf); });

export const contextNotes = Effect.fnUntraced(function* (incident: string) {
  const group = yield* groupFor(incident);
  return (yield* sql.all<NoteRow>("SELECT * FROM notes WHERE forgotten = 0 AND incident IN (SELECT value FROM json_each(?)) ORDER BY seq DESC LIMIT 60",
    JSON.stringify(group?.members ?? [incident]))).map(noteOf);
});

export interface Case {
  readonly jobId: string; readonly incident: string; readonly app: string; readonly environment: string; readonly title: string; readonly headline: string | null;
  readonly verdict: string; readonly observed: boolean; readonly cause: string | null; readonly ruledOut: ReadonlyArray<string>; readonly atMs: number | null;
  /** The release it started after, when one was seen, and what became of the pull requests made for it. */
  readonly revision: string | null; readonly pulls: ReadonlyArray<{ readonly number: number; readonly state: string; readonly outcome: string | null }>;
}

interface CaseRow { id: string; subject: string; app: string; environment: string; title: string; result: string; at_ms: number | null; revision: string | null }
interface Body { title?: unknown; cause?: unknown; ruled_out?: unknown; challenge?: unknown }

/**
 * Finished investigations of an app (or of every app), newest first. The cause and headline are the words of a
 * reading that agreed with the verdict; a case nobody agreed on has none.
 */
export const casesOf = Effect.fnUntraced(function* (app: string | null, limit = 30) {
  const rows = yield* sql.all<CaseRow>(
    `SELECT j.id, j.subject, i.app, i.environment, i.title, j.result, (SELECT at_ms FROM events e WHERE e.seq = json_extract(j.result, '$.seq')) AS at_ms,
       (SELECT d.revision FROM starts s JOIN deploys d ON d.seq = s.deploy_seq WHERE s.incident = j.subject) AS revision
     FROM jobs j JOIN incidents i ON i.id = j.subject
     WHERE j.kind = 'investigation' AND j.state = 'completed' AND j.result IS NOT NULL AND (? IS NULL OR i.app = ?) ORDER BY j.created_seq DESC LIMIT ?`,
    app, app, limit);
  const out: Case[] = [];
  for (const r of rows) {
    const result = JSON.parse(r.result) as { verdict: string; observed?: boolean; readings?: Array<{ verdict: string | null; findingId: string | null }> };
    const agreeing = (result.readings ?? []).filter((x) => x.verdict === result.verdict && x.findingId).map((x) => x.findingId!);
    const bodies = agreeing.length
      ? (yield* sql.all<{ body: string }>(`SELECT body FROM findings WHERE id IN (${agreeing.map(() => "?").join(",")}) ORDER BY rowid`, ...agreeing)).map((f) => JSON.parse(f.body) as Body).filter((b) => !b.challenge)
      : [];
    const first = <K extends keyof Body>(key: K) => bodies.map((b) => b[key]).find((v): v is string => Predicate.isString(v) && v.trim().length > 0) ?? null;
    const pulls = yield* sql.all<{ number: number; state: string; outcome: string | null }>("SELECT p.number, p.state, l.outcome FROM links l JOIN pulls p ON p.url = l.url WHERE l.incident = ? ORDER BY l.seq", r.subject);
    out.push({
      jobId: r.id, incident: r.subject, app: r.app, environment: r.environment, title: r.title, headline: first("title"), verdict: result.verdict, observed: result.observed === true, cause: first("cause"),
      ruledOut: [...new Set(bodies.flatMap((b) => (Array.isArray(b.ruled_out) ? b.ruled_out.filter(Predicate.isString) : [])))].slice(0, 6), atMs: r.at_ms, revision: r.revision, pulls });
  }
  return out; });

const day = (ms: number | null) => (ms === null ? "earlier" : new Date(ms).toISOString().slice(0, 10));
const VERDICT: Record<string, string> = { real: "real", not_real: "not real", unsure: "not settled" };

/** A case in one line, as an agent reads it. */
export const caseLine = (c: Case) => {
  const fix = c.pulls.map((p) => `fix #${p.number} ${p.outcome === "held" ? "held" : p.outcome === "recurred" ? "did not hold" : p.state}`).join(", ");
  return `${day(c.atMs)} ${c.environment}: «${c.headline ?? c.title}» was judged ${VERDICT[c.verdict] ?? c.verdict}${c.cause ? `; cause: ${c.cause}` : ""}${c.ruledOut.length ? `; ruled out: ${c.ruledOut.join(", ")}` : ""}${c.revision ? `; began after release ${c.revision.slice(0, 12)}` : ""}${fix ? `; ${fix}` : ""}`;
};
const WHO: Record<NoteOrigin, string> = { owner: "the owner", agent: "an earlier investigation", session: "an OpenCode session", overwatch: "Overwatch" };
export const noteLine = (n: Note) => `${day(n.atMs)} from ${WHO[n.origin]}${n.incident ? "" : " (about the app)"}: ${n.text}`;

/**
 * What the next investigation of a problem is told from before, as lines: the owner's context on this problem, the
 * app's lessons and outcomes, then earlier cases (those with the same words as this problem first).
 */
export const remembered = Effect.fnUntraced(function* (app: string, incident: string, title: string) {
  const notes = yield* notesOf(app, incident, 60);
  const own = (yield* contextNotes(incident)).filter((n) => n.origin === "owner"), rest = notes.filter((n) => n.origin !== "owner" || n.kind !== "context").slice(0, 12);
  const same = fold(title);
  const cases = (yield* casesOf(app, 40)).filter((c) => c.incident !== incident).sort((a, b) => Number(fold(b.title) === same) - Number(fold(a.title) === same)).slice(0, 8);
  return { context: own.map(noteLine), lessons: rest.map(noteLine), cases: cases.map(caseLine) }; });

/** Literal, case-insensitive search over an app's cases and notes, for a tool: the lines that contain the words. */
export const recall = Effect.fnUntraced(function* (app: string | null, text: string) {
  const needle = fold(text.trim());
  const cases = (yield* casesOf(app, 200)).map((c) => ({ kind: "case" as const, incident: c.incident, jobId: c.jobId, line: caseLine(c) }));
  const notes = (yield* notesOf(app, null, 200)).map((n) => ({ kind: "note" as const, incident: n.incident, jobId: n.jobId, line: noteLine(n) }));
  return [...cases, ...notes].filter((x) => !needle || fold(x.line).includes(needle)).slice(0, 40); });

/** What the page shows of an app's memory: its notes and its past investigations. */
export const knowledge = Effect.gen(function* () {
  return { notes: yield* notesOf(null, null, 60), cases: (yield* casesOf(null, 30)).map(({ ruledOut: _, ...c }) => c) }; });
