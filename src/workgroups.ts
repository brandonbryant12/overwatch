/** Connected, undissolved causes share one investigation workspace. The oldest admitted member leads it. */
import { Effect } from "effect";
import { sql } from "./store.ts";

export interface WorkGroup { lead: string; members: string[]; causes: string[] }

export const workGroups = Effect.gen(function* () {
  const links = yield* sql.all<{ cause: string; incident: string }>(`SELECT m.cause, m.incident FROM cause_members m
    JOIN causes c ON c.id = m.cause AND c.dissolved = 0 JOIN incidents i ON i.id = m.incident
    ORDER BY i.first_seq, i.id, c.seq, c.id`);
  const causes = new Map<string, string[]>(), incidents = new Map<string, string[]>();
  for (const { cause, incident } of links) {
    if (!causes.has(cause)) causes.set(cause, []);
    if (!incidents.has(incident)) incidents.set(incident, []);
    causes.get(cause)!.push(incident);
    incidents.get(incident)!.push(cause);
  }
  const visited = new Set<string>(), groups: WorkGroup[] = [];
  for (const lead of incidents.keys()) {
    if (visited.has(lead)) continue;
    const members = new Set([lead]), names = new Set<string>();
    for (const member of members) {
      visited.add(member);
      for (const cause of incidents.get(member)!) {
        if (names.has(cause)) continue;
        names.add(cause);
        for (const other of causes.get(cause)!) members.add(other);
      }
    }
    groups.push({ lead, members: [...members], causes: [...names] });
  }
  return groups;
});

export const groupFor = Effect.fnUntraced(function* (id: string) {
  return (yield* workGroups).find((g) => g.members.includes(id) || (id.startsWith("cause:") && g.causes.includes(id.slice(6))));
});

export const leadOf = (id: string) => groupFor(id).pipe(Effect.map((g) => g?.lead ?? id));
export const subjectsOf = (group: WorkGroup) => [...group.members, ...group.causes.map((id) => `cause:${id}`)];

export const groupDescription = Effect.fnUntraced(function* (group: WorkGroup) {
  const issues = yield* sql.all<{ id: string; title: string; environment: string; revision: string | null }>(
    `SELECT i.id, i.title, i.environment, (SELECT revision FROM deploys WHERE app = i.app AND environment = i.environment ORDER BY seq DESC LIMIT 1) AS revision
       FROM incidents i WHERE id IN (SELECT value FROM json_each(?)) ORDER BY first_seq, id`, JSON.stringify(group.members));
  const previous = yield* sql.all<{ subject: string; verdict: string; finding: string | null }>(`SELECT j.subject,
    json_extract(j.result, '$.verdict') AS verdict, (SELECT json_extract(f.body, '$.summary') FROM findings f
    JOIN runs r ON r.id = f.run_id WHERE r.job_id = j.id AND f.verdict = json_extract(j.result, '$.verdict')
    ORDER BY f.rowid LIMIT 1) AS finding FROM jobs j WHERE j.kind = 'investigation' AND j.result IS NOT NULL
    AND j.subject IN (SELECT value FROM json_each(?)) ORDER BY j.created_seq DESC LIMIT 8`, JSON.stringify(group.members));
  const causes = yield* sql.all<{ title: string; summary: string }>(
    "SELECT title, summary FROM causes WHERE id IN (SELECT value FROM json_each(?)) ORDER BY seq", JSON.stringify(group.causes));
  return [...causes.map((c) => `${c.title}: ${c.summary}`), ...issues.map((i) => `${i.id} in ${i.environment} (deployed revision ${i.revision ?? "unknown"}): ${i.title}`),
    ...previous.map((j) => `Prior investigation on ${j.subject}: ${j.verdict}. ${j.finding ?? ""}`.trim())];
});
