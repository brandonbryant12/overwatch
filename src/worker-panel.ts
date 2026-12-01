/** Own the visibility of service workers independently of their model runs. Interactive handoffs bypass this path. */
import { Effect } from "effect";
import { clock } from "./clock.ts";
import type { OpenCode } from "./opencode.ts";
import type { Clean, Permit, StoreShape } from "./store.ts";

export const hideWorker = Effect.fnUntraced(function* (oc: Pick<OpenCode, "archive">, store: StoreShape, session: string, missingIsHidden = false) {
  yield* oc.archive(yield* store.permit("peer", null, { archive: session }, [session]), session).pipe(
    Effect.catchTag("PeerError", (e) => missingIsHidden && e.status === 404 ? Effect.void : Effect.fail(e)));
  yield* store.tx((w) => Effect.gen(function* () {
    yield* w.run("INSERT INTO worker_panel (session, created_ms, hidden) VALUES (?, ?, 1) ON CONFLICT(session) DO UPDATE SET hidden = 1", session as Clean, clock.now());
    yield* w.event("worker_hidden", null, { session });
  }));
});

/** Record the ID before the first network write, including doctor and lens sessions that have no runs row. */
export const createWorkerSession = Effect.fnUntraced(function* (oc: OpenCode, store: StoreShape, permit: Permit, input: Parameters<OpenCode["createSession"]>[1]) {
  yield* store.tx((w) => Effect.gen(function* () {
    yield* w.run("INSERT OR IGNORE INTO worker_panel (session, created_ms) VALUES (?, ?)", input.id as Clean, clock.now());
    yield* w.event("worker_created_intent", null, { session: input.id });
  }));
  yield* oc.createSession(permit, input);
  yield* hideWorker(oc, store, input.id);
});

/** Seed older stores from Overwatch's own IDs. Never select user sessions by their title or working directory. */
export const archiveBacklog = Effect.fnUntraced(function* (oc: Pick<OpenCode, "archive">, store: StoreShape) {
  if (!(yield* store.meta("worker_panel_seeded"))) yield* store.tx((w) => Effect.gen(function* () {
    yield* w.run("INSERT OR IGNORE INTO worker_panel (session, created_ms) SELECT session_id, 0 FROM runs");
    yield* w.run(`INSERT OR IGNORE INTO worker_panel (session, created_ms)
      SELECT coalesce(json_extract(data,'$.doctor'),json_extract(data,'$.lens')), 0 FROM events
      WHERE kind = 'intent' AND json_extract(data,'$.kind') = 'peer'
      AND coalesce(json_extract(data,'$.doctor'),json_extract(data,'$.lens')) GLOB 'ses_*'`);
    yield* w.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('worker_panel_seeded', '1')");
    yield* w.event("worker_panel_seeded", null, {});
  }));
  // Give an in-flight create its full peer timeout before interpreting a missing session as settled.
  const due = yield* store.all<{ session: string }>("SELECT session FROM worker_panel WHERE hidden = 0 AND created_ms <= ? ORDER BY created_ms, session LIMIT 20", clock.now() - 60_000);
  for (const { session } of due) yield* hideWorker(oc, store, session, true);
});
