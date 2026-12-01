import { Effect } from "effect";
import { apiError } from "./errors.ts";
import type { Plan } from "./inbox.ts";
import { type Clean, sql } from "./store.ts";

/** Existing and new completed jobs wait until the owner acknowledges the individual result. */
export const pendingReviews = sql.all<{ jobId: string; subject: string; verdict: string; grouped: number; atMs: number | null }>(`SELECT j.id AS jobId, j.subject,
  coalesce(json_array_length(j.inputs,'$.group.members'), 0) AS grouped, e.at_ms AS atMs,
  json_extract(j.result, '$.verdict') AS verdict FROM jobs j LEFT JOIN events e ON e.seq = json_extract(j.result,'$.seq') WHERE j.kind = 'investigation' AND state = 'completed'
  AND j.result IS NOT NULL AND reviewed = 0 ORDER BY coalesce(json_extract(result, '$.seq'), created_seq) DESC, id`);

export const reviewInvestigation = Effect.fnUntraced(function* (jobId: string) {
  const job = yield* sql.get<{ subject: string; state: string; result: string | null }>(
    "SELECT subject, state, result FROM jobs WHERE id = ? AND kind = 'investigation'", jobId);
  if (!job) return yield* apiError(404, "Unknown investigation");
  if (job.state !== "completed" || !job.result) return yield* apiError(409, "The investigation is still in progress");
  return {
    op: "review", subject: jobId, body: {},
    change: (w) => Effect.gen(function* () {
      const changed = yield* w.run("UPDATE jobs SET reviewed = 1 WHERE id = ? AND reviewed = 0", jobId as Clean);
      if (changed.changes) yield* w.event("investigation_reviewed", job.subject as Clean, { job: jobId });
      return { jobId };
    }),
  } satisfies Plan<{ jobId: string }>;
});
