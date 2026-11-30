/**
 * A problem told for a person: a headline, what is happening, how Overwatch reached its conclusion, and what has been
 * done about it, in sentences. Everything here is read from what the service stored; nothing is decided here (the
 * verdict, counts and groups are the service's). Pure: no view layer.
 */
import type { Finding, HistoryEvent, Incident, InvestigationResult, ItemDetail, Snapshot } from "./domain/Overwatch.ts";
import * as m from "./model.ts";

const LEVEL = /^\s*(?:\[?(?:ERROR|ERR|WARN|WARNING|FATAL|CRITICAL|CRIT|PANIC|SEVERE)\]?[:\s-]+)/i;

/** A log line made easier to read as a title: the level word goes (severity is shown apart), the first letter is raised. */
export function plainTitle(title: string): string {
  const rest = title.replace(LEVEL, "").trim() || title.trim();
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/** The investigation readings that agree with the latest adjudicated verdict, best first. */
function agreeing(d: ItemDetail | null): ReadonlyArray<Finding> {
  if (!d) return [];
  const latest = d.investigations.filter((x) => x.result).at(-1)?.result ?? null;
  const ids = latest ? latest.readings.filter((r) => r.verdict === latest.verdict).flatMap((r) => (r.findingId ? [r.findingId] : [])) : [];
  const own = d.findings.filter((f) => ids.includes(f.id) && !f.body?.challenge);
  return own.length ? own : d.findings.filter((f) => !f.body?.challenge).slice(-1);
}

/** Whether the headline is a model's words (an investigation's or an AI lens's) rather than the log line. */
export interface Told {
  readonly headline: string;
  readonly written: boolean;
  readonly summary: string | null;
  readonly impact: string | null;
  readonly next: string | null;
}

/** The headline and summary a person reads first. A model's plain words when there are any, else the log line tidied. */
export function told(i: Incident, d: ItemDetail | null): Told {
  const f = agreeing(d);
  const pick = (key: "title" | "summary" | "impact" | "next_check") =>
    f.map((x) => x.body?.[key]).find((v): v is string => typeof v === "string" && v.trim().length > 0 && v.trim().toLowerCase() !== "none") ?? null;
  const ai = d?.lens?.source === "ai" ? d.lens : null;
  const headline = i.headline ?? pick("title") ?? ai?.title ?? null;
  const summary = i.summary ?? pick("summary") ?? ai?.summary ?? null;
  return { headline: headline ?? plainTitle(i.title), written: headline !== null, summary, impact: pick("impact"), next: pick("next_check") };
}

/** The same, from the snapshot alone (an inbox row or a list). */
export const headlineOf = (i: Pick<Incident, "title" | "headline">): string => i.headline ?? plainTitle(i.title);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const AGENTS = (n: number) => plural(n, "agent");

/** An investigation's outcome as sentences: the conclusion, then how it was reached. */
export function conclusion(r: InvestigationResult): { readonly title: string; readonly how: string; readonly tone: "real" | "not_real" | "unsure" } {
  const c = r.counts ?? {};
  const real = c.real ?? 0, notReal = c.not_real ?? 0, unsure = c.unsure ?? 0, missing = c.missing ?? 0;
  const tone = r.verdict === "real" ? "real" : r.verdict === "not_real" ? "not_real" : "unsure";
  const title = tone === "real" ? (r.observed ? "Confirmed: this is a real problem" : "Probably real, but not seen in telemetry")
    : tone === "not_real" ? "Not a real problem" : "Not settled";
  const votes: Array<string> = [];
  if (real) votes.push(`${real} found it real`);
  if (notReal) votes.push(`${notReal} found it not real`);
  if (unsure) votes.push(`${unsure} could not tell`);
  if (missing) votes.push(`${missing} did not finish`);
  const asked = `${AGENTS(r.planned)} looked at it independently: ${votes.join(", ") || "none reported"}.`;
  const challenger = !r.challenge ? ""
    : r.challenge.outcome === "upheld" ? " A challenger then tried to disprove it and could not."
    : r.challenge.outcome === "disproved" ? " A challenger then showed it was wrong, so it does not stand."
    : r.challenge.outcome === "unsure" ? " A challenger then tried to disprove it and could not decide."
    : " A challenger was asked to disprove it but did not report.";
  const seen = r.verdict !== "real" ? ""
    : r.observed ? ` The conclusion rests on ${r.observations ? plural(r.observations, "line") : "lines"} read from your logs or metrics.`
    : " Nothing in your logs or metrics confirmed it; it rests on reading the code.";
  return { title, how: asked + challenger + seen, tone };
}

/** One line of what happened to a problem, with where it leads. */
export interface Moment {
  readonly atMs: number;
  readonly text: string;
  readonly who: "overwatch" | "you" | "agents" | "system";
  readonly tone: "neutral" | "good" | "bad" | "note";
  /** An investigation the line is about, opened on click. */
  readonly investigation?: string;
  readonly href?: string;
}

const WAY = (way: unknown): string => {
  if (!way || typeof way !== "object") return "";
  const w = way as { kind?: string; when?: string | null; untilMs?: number | null; reason?: string | null };
  const until = w.when ? " until it gets worse" : w.untilMs ? ` until ${new Date(w.untilMs).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : w.kind === "later" ? " until something changes" : "";
  const said = w.reason ? ` (“${w.reason}”)` : "";
  return w.kind === "done" ? `You marked it done; it comes back if it happens again${said}`
    : w.kind === "later" ? `You put it off${until}${said}`
    : w.kind === "never" ? `You muted it; only a much worse or more severe return brings it back${said}`
    : "";
};

const FIX_STORY: Record<string, string> = {
  queued: "A fix was requested; Overwatch is checking whether one is allowed",
  proposing: "An agent is choosing the change for a fix",
  verifying: "A fix is being verified in isolation",
  verified: "A fix was verified and is ready for your review",
  published: "A draft pull request was opened",
  blocked: "No fix was made: blocked",
  ineligible: "No fix was made: the problem does not qualify",
  refused: "No fix was made: the agent's choice was refused",
  verify_failed: "A fix failed verification",
  stale: "A fix went out of date before it was used",
  unresolved: "A fix could not read the code base",
};

/** What happened to a problem, oldest first, in sentences; bookkeeping events (seen, intents, steps) are left out. */
export function story(i: Incident, d: ItemDetail | null, snapshot: Snapshot | null): ReadonlyArray<Moment> {
  const out: Array<Moment> = [];
  const started = snapshot ? [...snapshot.deploys].reverse().find((x) => x.app === i.app && x.environment === i.environment && x.seq < i.firstSeq) : undefined;
  const history: ReadonlyArray<HistoryEvent> = d?.history ?? [];
  const jobs = new Map((d?.investigations ?? []).map((x, n) => [x.jobId, n + 1]));
  let firstSeen = false;
  for (const e of history) {
    const data = e.data as Record<string, unknown>;
    const text = (k: string) => (typeof data[k] === "string" ? (data[k] as string) : "");
    switch (e.kind) {
      case "incident":
        if (data.metric) out.push({ atMs: e.atMs, text: `The gauge went ${text("state") || "over its limit"}`, who: "overwatch", tone: "bad" });
        else if (!firstSeen) {
          firstSeen = true;
          out.push({ atMs: e.atMs, text: `First seen in ${i.environment}${started ? `, after release ${started.revision.slice(0, 7)}` : ""}`, who: "overwatch", tone: "bad" });
        }
        break;
      case "investigation_queued": {
        const n = jobs.get(text("job"));
        out.push({
          atMs: e.atMs,
          text: data.origin === "automatic" ? `Overwatch started investigation ${n ?? ""}`.trim() : `Investigation ${n ?? ""} was requested`.replace("  ", " "),
          who: data.origin === "automatic" ? "overwatch" : "you",
          tone: "neutral",
          ...(text("job") ? { investigation: text("job") } : {}),
        });
        break;
      }
      case "adjudicated": {
        const r = data.result as InvestigationResult | undefined;
        if (r && typeof r.verdict === "string") {
          const c = conclusion(r);
          out.push({ atMs: e.atMs, text: `${c.title}. ${c.how}`, who: "agents", tone: c.tone === "real" ? "bad" : c.tone === "not_real" ? "good" : "note", ...(text("job") ? { investigation: text("job") } : {}) });
        }
        break;
      }
      case "finding": {
        // Readings of an investigation are told by its outcome; a lone finding (a question's) is told here.
        const f = d?.findings.find((x) => x.id === text("id"));
        const inInvestigation = d?.investigations.some((x) => x.result?.readings.some((r) => r.findingId === text("id")));
        if (!inInvestigation && f && !f.body?.challenge) {
          out.push({ atMs: e.atMs, text: `An agent concluded it is ${f.verdict === "real" ? "real" : f.verdict === "not_real" ? "not real" : "unclear"}${f.body?.cause ? `: ${f.body.cause}` : ""}`, who: "agents", tone: f.verdict === "real" ? "bad" : "good" });
        }
        break;
      }
      case "action":
        out.push({ atMs: e.atMs, text: data.action === "undo" ? "You put it back in the inbox" : WAY(data.way) || "You decided on it", who: "you", tone: "neutral" });
        break;
      case "returned":
        out.push({ atMs: e.atMs, text: `It came back: ${text("reason") || (m.RETURN_LABEL[text("code")] ?? "")}`, who: "overwatch", tone: "bad" });
        break;
      case "asked":
        out.push({ atMs: e.atMs, text: `You asked: “${text("text")}”`, who: "you", tone: "neutral" });
        break;
      case "answered":
        out.push({ atMs: e.atMs, text: data.failed ? `Your question went unanswered: ${text("failed")}` : "An agent answered your question (below)", who: "agents", tone: data.failed ? "note" : "neutral" });
        break;
      case "corrected":
        out.push({ atMs: e.atMs, text: `You corrected Overwatch: “${text("text")}”; the next investigation reads it`, who: "you", tone: "neutral" });
        break;
      case "opened":
        out.push({ atMs: e.atMs, text: "You opened it in OpenCode", who: "you", tone: "neutral" });
        break;
      case "quieted":
        out.push({ atMs: e.atMs, text: "It went quiet: nothing new for three checks in a row", who: "overwatch", tone: "good" });
        break;
      case "deadline":
        out.push({ atMs: e.atMs, text: "The time you set with Later came", who: "overwatch", tone: "note" });
        break;
      case "fix": {
        const fix = d?.fixes.find((x) => x.id === text("id"));
        const pr = text("state") === "published" && fix?.pr ? ` (#${fix.pr.number})` : "";
        const reason = text("reason") && !["verified", "published"].includes(text("state")) ? `: ${text("reason")}` : "";
        out.push({ atMs: e.atMs, text: `${FIX_STORY[text("state")] ?? `Fix: ${text("state")}`}${pr}${reason}`, who: "overwatch", tone: ["verified", "published"].includes(text("state")) ? "good" : "note", ...(fix?.pr && text("state") === "published" ? { href: fix.pr.url } : {}) });
        break;
      }
      case "comparison":
        if (data.regression) out.push({ atMs: e.atMs, text: `Staging showed it as new since its release`, who: "overwatch", tone: "bad" });
        break;
      case "raised":
        out.push({ atMs: e.atMs, text: data.on ? "You raised it: worth a look, so it stays in Needs you" : "You lowered it", who: "you", tone: "neutral" });
        break;
      case "linked":
        out.push({ atMs: e.atMs, text: `A pull request was linked from OpenCode: ${typeof data.number === "number" ? `#${data.number}` : ""}${text("title") ? ` ${text("title")}` : ""}`.trim(), who: "agents", tone: "good", ...(text("url") ? { href: text("url") } : {}) });
        break;
      case "lens":
        out.push({ atMs: e.atMs, text: "An agent drew a picture of the evidence", who: "agents", tone: "neutral" });
        break;
      default:
        break;
    }
  }
  if (!firstSeen) out.unshift({ atMs: i.firstMs, text: `First seen in ${i.environment}${started ? `, after release ${started.revision.slice(0, 7)}` : ""}`, who: "overwatch", tone: "bad" });
  return out;
}

/** Where a problem stands now, in one short line. */
export function standing(i: Incident, nowMs: number): string {
  const count = i.exact ? plural(i.count, "time") : `at least ${plural(i.count, "time")}`;
  const when = i.active ? `still happening, last ${m.ago(i.lastMs, nowMs)}` : `quiet since ${m.ago(i.lastMs, nowMs)}`;
  return `Seen ${count}, first ${m.ago(i.firstMs, nowMs)} · ${when}`;
}

const HANDLE = /\be_[A-Za-z0-9_-]{4,}…?/g;

/**
 * A search excerpt as words: a stored finding or claim can come back as JSON, cut short; show its sentences (strings
 * with a space in them), not its syntax, and leave evidence handles out.
 */
export function readable(text: string): string {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return t.replace(HANDLE, "").replace(/\s{2,}/g, " ").trim();
  const words: Array<string> = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (/\s/.test(v.trim())) words.push(v.trim());
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
  };
  try {
    walk(JSON.parse(t));
  } catch {
    for (const m of t.matchAll(/"((?:[^"\\]|\\.){8,})"/g)) if (/\s/.test(m[1]!)) words.push(m[1]!.replace(/\\"/g, '"'));
  }
  return words.join(" · ").replace(HANDLE, "").replace(/\s{2,}/g, " ").trim();
}
