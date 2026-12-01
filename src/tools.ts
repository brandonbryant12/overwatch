/**
 * The investigation tools a session calls through MCP. A call is tied to its run only by the session ID OpenCode
 * attaches to it; nothing in a prompt or an argument grants access.
 *
 * Evidence by handle: every piece of telemetry, code or history is cut into pieces, cleaned, bounded to 16 KiB and
 * stored with an unpredictable handle *before* it is returned. A filing cites handles; it never supplies a quote or a
 * source. Every cited handle must have been delivered to this same attempt, or the whole filing is refused with the
 * handles that are valid. The owner's question, instructions, tool arguments and other findings get no handle, so
 * they cannot be cited.
 *
 * Each tool's parameters are a Schema: it is published as the tool's input schema (closed objects) and decodes the
 * arguments. The raw arguments reach `call`, so a call counts toward the run's budget and a fixer's malformed
 * proposal is stored as refused, whatever its shape.
 */
import { Context, Effect, FileSystem, Layer, Option, Path, Predicate, Schema } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { createHash, randomBytes } from "node:crypto";
import { AppConfig, LIMITS, type DbTarget } from "./config.ts";
import { clock } from "./clock.ts";
import { group as groupCause, related } from "./causes.ts";
import { queryDb, queryOwnerDb, type DbRequest } from "./db.ts";
import { askDatadog, branches, DATADOG, diff, KUBE, kube, places, removeWorktree, resolveRef, worktree, worktrees } from "./explore.ts";
import { note as addNote, recall } from "./notes.ts";
import { releaseContext, startOf } from "./releases.ts";
import { review } from "./review.ts";
import { fetchRemotes } from "./repo.ts";
import { type ApiError, Refusal } from "./errors.ts";
import { run as exec } from "./exec.ts";
import { afterFinding } from "./inbox.ts";
import { clean, truncate } from "./redact.ts";
import { type Full, json, type Clean, Store } from "./store.ts";

export { Refusal };

export interface Code { readonly expected: string | null; readonly read: string | null; readonly deployed: boolean }
export type Origin = "telemetry" | "code" | "history" | "generated";
export interface RunContext {
  readonly groupedTelemetry?: boolean;
  readonly telemetry: Readonly<Record<string, ReadonlyArray<{ at: number; text: string; origin?: Origin }>>>;
  readonly repo: string | null;
  readonly deadline: number;
  /** How long the run was given, for saying so when it has passed. Absent: the default for every session. */
  readonly limitMs?: number;
  readonly role?: "investigator" | "challenger" | "responder" | "fixer";
  readonly options?: Options;
  readonly databases?: ReadonlyArray<DbTarget>;
  /** Where the run is looking, for the exploring tools: its app and environment, and the problem when it is about one. */
  readonly app?: string;
  readonly environment?: string;
  readonly subject?: string;
}
export interface Options { readonly commits: ReadonlyArray<{ sha: string; subject: string }>; readonly keys: ReadonlyArray<{ path: string; key: string }> }
export type Proposal = { kind: "revert"; commit: string } | { kind: "setting"; path: string; key: string } | { kind: "abstain" };
export interface Owner { readonly exists: (sessionId: string) => Effect.Effect<boolean>; readonly inbox: Effect.Effect<unknown, ApiError | Full>; readonly get: (id: string) => Effect.Effect<unknown, ApiError | Full>; readonly handoff?: (id: string) => Effect.Effect<unknown, ApiError | Full>; readonly search: (text: string) => Effect.Effect<unknown, ApiError | Full>; readonly act: (id: string, body: Record<string, unknown>) => Effect.Effect<unknown, ApiError | Full>; readonly correct?: (args: { app: string; text: string; incident?: string; environment?: string }) => Effect.Effect<unknown, ApiError | Full>; readonly investigate?: (id: string) => Effect.Effect<unknown, ApiError | Full>; readonly brief?: (args: { audience?: string; afterSeq?: number; throughSeq?: number }) => Effect.Effect<unknown, ApiError | Full>; readonly outlook?: Effect.Effect<unknown, ApiError | Full>; readonly db?: (args: DbRequest) => Effect.Effect<unknown, Refusal | ApiError | Full> }
export interface Piece { readonly handle: string; readonly source: string; readonly text: string }

const Int = Schema.Int, Text = Schema.String, Texts = Schema.Array(Schema.String), Empty = Schema.Record(Schema.String, Schema.Never);
const Telemetry = Schema.Struct({ source: Text, since: Schema.optionalKey(Schema.NullOr(Int)), until: Schema.optionalKey(Schema.NullOr(Int)), query: Schema.optionalKey(Text), cursor: Schema.optionalKey(Text) });
const DbInput = Schema.Struct({ target: Text, query: Schema.optionalKey(Text), params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))), sql: Schema.optionalKey(Text) });
const CodeSearch = Schema.Struct({ pattern: Text, path: Schema.optionalKey(Text), ref: Schema.optionalKey(Text) });
const CodeRead = Schema.Struct({ path: Text, from: Int, to: Int, ref: Schema.optionalKey(Text) });
const DiffInput = Schema.Struct({ from: Schema.optionalKey(Text), to: Schema.optionalKey(Text), path: Schema.optionalKey(Text) });
const Place = { app: Schema.optionalKey(Text), environment: Schema.optionalKey(Text) };
const RepoInput = Schema.Struct({ action: Schema.Literals(["places", "fetch", "branches", "worktree", "worktrees", "remove"]), app: Schema.optionalKey(Text), ref: Schema.optionalKey(Text), name: Schema.optionalKey(Text) });
const DatadogInput = Schema.Struct({ kind: Schema.Literals(DATADOG), query: Text, minutes: Schema.optionalKey(Int), until: Schema.optionalKey(Int), ...Place });
const KubeInput = Schema.Struct({ what: Schema.Literals(KUBE), pod: Schema.optionalKey(Text), container: Schema.optionalKey(Text), previous: Schema.optionalKey(Schema.Boolean), minutes: Schema.optionalKey(Int), ...Place });
const CasesInput = Schema.Struct({ text: Schema.optionalKey(Text), app: Schema.optionalKey(Text) });
const RelatedInput = Schema.Struct({ id: Schema.optionalKey(Text) });
const NoteInput = Schema.Struct({ text: Text, app: Schema.optionalKey(Text), incident: Schema.optionalKey(Text) });
const GroupInput = Schema.Struct({ title: Text, summary: Schema.optionalKey(Text), kind: Schema.optionalKey(Schema.Literals(["root_cause", "design"])), incidents: Texts });
const History = Schema.Struct({ path: Schema.optionalKey(Text), ref: Schema.optionalKey(Text) });
const ChallengeInput = Schema.Struct({ outcome: Schema.Literals(["upheld", "disproved", "unsure"]), reason: Text, evidence: Texts });
const Kind = Schema.Literals(["revert", "setting", "abstain"]);
const ProposalInput = Schema.Struct({ kind: Kind, commit: Schema.optionalKey(Text), path: Schema.optionalKey(Text), key: Schema.optionalKey(Text) });
const GetInput = Schema.Struct({ id: Text }), SearchInput = Schema.Struct({ text: Text }), CorrectInput = Schema.Struct({ app: Text, text: Text, incident: Schema.optionalKey(Text), environment: Schema.optionalKey(Text) });
const ActInput = Schema.Struct({ id: Text, action: Schema.Literals(["done", "later", "never", "undo", "seen", "raise", "lower", "link"]), url: Schema.optionalKey(Text), title: Schema.optionalKey(Text), until: Schema.optionalKey(Int), when: Schema.optionalKey(Text), reason: Schema.optionalKey(Text), actionSeq: Schema.optionalKey(Int), throughSeq: Schema.optionalKey(Int) });
const BriefInput = Schema.Struct({ audience: Schema.optionalKey(Schema.Literals(["owner", "team"])), afterSeq: Schema.optionalKey(Int), throughSeq: Schema.optionalKey(Int) });
const Claim = Schema.Struct({ statement: Text, evidence: Texts });
const findingFields = { verdict: Schema.Literals(["real", "not_real", "unsure"]), title: Schema.optionalKey(Text), summary: Schema.optionalKey(Text), lesson: Schema.optionalKey(Text), same_cause_as: Schema.optionalKey(Texts), cause: Text, ruled_out: Texts, not_checked: Texts, next_check: Text, impact: Text, affected: Texts, since: Schema.NullOr(Int), status: Text };
const FindingInput = Schema.Struct({ ...findingFields, claims: Schema.Array(Claim) });
const FindingShape = Schema.Struct({ ...findingFields, claims: Schema.Array(Schema.Unknown) });

/** Every tool: its name, what the model is told, and its parameters. */
export const TOOLS = [
  { name: "ow_telemetry", description: "Read this investigation's telemetry as evidence pieces, 50 per call, oldest first. To read further, call again with the same arguments and cursor set to nextCursor.", parameters: Telemetry },
  { name: "ow_db", description: "Run a read-only named query (or SELECT when allowed) on a configured database target.", parameters: DbInput },
  { name: "ow_code_search", description: "Search the code for literal text: at the deployed commit, or at ref (any commit SHA or branch; it is fetched when missing).", parameters: CodeSearch },
  { name: "ow_code_read", description: "Read lines of a file: at the deployed commit, or at ref (any commit SHA or branch).", parameters: CodeRead },
  { name: "ow_history", description: "The last commits: of the deployed commit, or of ref (any commit SHA or branch), optionally of one path.", parameters: History },
  { name: "ow_release", description: "The release this problem was first seen after: when it rolled out, the revision before it, and its commits with their pull requests and why any stands out.", parameters: Empty },
  { name: "ow_diff", description: "What changed between two commits or branches (from, to), optionally in one path. With neither, the release the problem started after: its previous revision to the deployed one.", parameters: DiffInput },
  { name: "ow_repo", description: "The checkout. fetch: update what the remote has; branches: recent branches. For the owner's sessions also places (every app's checkout folder, environments, running revisions and worktrees), worktree (app, ref, name?: a folder with that commit or someone's branch checked out, to open and work in), worktrees and remove.", parameters: RepoInput },
  { name: "ow_datadog", description: "Ask Datadog about this environment, read-only, over the last `minutes` (default 60) ending at `until` (ms) or now. kind metric: any metric query; logs or spans: the newest matching a search; latency: count, median and p95 per endpoint for a span search. To compare before and after a release, ask twice with different `until`.", parameters: DatadogInput },
  { name: "ow_kube", description: "Read this environment's cluster: pods, deployments, replicasets, statefulsets, events or usage as a table, or logs (pod, container, minutes?, previous?).", parameters: KubeInput },
  { name: "ow_cases", description: "What is known from before: past investigations of this app (verdict, cause, what was ruled out, what became of the fix) and kept notes, optionally only those containing text.", parameters: CasesInput },
  { name: "ow_related", description: "Other problems near this one (same release, same commit, same words in another environment, same half hour), and the app's other open problems. During an investigation pass a candidate id to read its stored observations and cite them, to judge whether several share one cause.", parameters: RelatedInput },
  { name: "ow_challenge", description: "File the challenge: upheld, disproved or unsure, with a reason and evidence handles you were given.", parameters: ChallengeInput },
  {
    name: "ow_proposal",
    description: "Select exactly one change from the options you were given: {kind:\"revert\", commit} (commit may be left out when there is one), {kind:\"setting\", path, key}, or {kind:\"abstain\"}. You never write the change itself.",
    parameters: ProposalInput,},
  { name: "ow_inbox", description: "The owner's inbox: four groups of problem IDs, as the page shows them.", parameters: Empty },
  { name: "ow_get", description: "One problem in full: counts, way out, history, findings, investigations, questions.", parameters: GetInput },
  { name: "ow_handoff", description: "Structured investigation context pack for a problem: checkout, deploy SHAs, diff hints, grounded evidence handles, env policy, MCP tools, starter prompt.", parameters: GetInput },
  { name: "ow_search", description: "Literal, case-insensitive search over problems, evidence, findings and questions.", parameters: SearchInput },
  { name: "ow_act", description: "Put a problem away (done, later, never), undo the current way out (with its actionSeq), mark it seen, or raise it into Needs you (lower takes it back); confirm these with the owner first. link records a pull request made for the problem (url, optional title): call it as soon as you open or find one for a problem you were handed.", parameters: ActInput },
  { name: "ow_correct", description: "Persist a cleaned playbook correction for an app (optionally tied to an incident or environment) and rebuild playbooks. Confirm with the owner first.", parameters: CorrectInput },
  { name: "ow_investigate", description: "Queue a manual multi-reader investigation + challenger pass for a problem (including watch-only environments). Confirm with the owner first.", parameters: GetInput },
  { name: "ow_brief", description: "Owner or team brief of what changed between two event sequence numbers.", parameters: BriefInput },
  { name: "ow_outlook", description: "Capacity forecasts, staging-vs-production comparisons, and recent watched commits with risk flags.", parameters: Empty },
  { name: "ow_review", description: "What is worth improving, from the last week of stored facts: problems that keep coming back, files that more than one problem's suspect commit changed, releases that problems began after, fixes that did not hold or are not released, and endpoints still slower than before their release.", parameters: Empty },
  { name: "ow_note", description: "Keep one thing worth knowing next time (a check that paid off, a dead end, a fact about the system) for an app, or about one problem (incident). Later investigations read it. No need to ask first.", parameters: NoteInput },
  { name: "ow_group", description: "Name a cause that several problems of one app share: a title, a summary in plain words, kind root_cause or design (a design issue), and the problem IDs. Confirm with the owner first.", parameters: GroupInput },
  { name: "ow_finding", description: "File the finding. title: what is wrong in plain words for a person, under 70 characters, not the log line. summary: two or three plain sentences on what is happening, since when and who it affects. Each claim cites evidence handles you were given. Optional: lesson (one sentence a later investigator of this app should know) and same_cause_as (IDs of other problems that share this cause).", parameters: FindingInput },
] as const;
export type ToolName = (typeof TOOLS)[number]["name"];
const OWNER_TOOLS: ReadonlyArray<string> = ["ow_inbox", "ow_get", "ow_handoff", "ow_search", "ow_act", "ow_correct", "ow_investigate", "ow_brief", "ow_outlook", "ow_note", "ow_group", "ow_review"];
/** Tools that look further than the evidence handed over: a run uses them on its own environment, the owner's sessions on any. */
const EXPLORING: ReadonlyArray<string> = ["ow_repo", "ow_datadog", "ow_kube", "ow_cases", "ow_related"];

/** A tool's parameters as a closed JSON Schema object, for MCP's tools/list. */
export const inputSchema = (parameters: Schema.Top): Record<string, unknown> => {
  const document = Schema.toJsonSchemaDocument(parameters, { onExcessProperty: "error" });
  return Object.keys(document.definitions).length ? { ...document.schema, $defs: document.definitions } : { ...document.schema };
};

/** Decodes a tool's arguments with its Schema, extra fields refused; a mismatch is a Refusal the model reads. */
const decode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown, what: string): Effect.Effect<S["Type"], Refusal> =>
  Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
    Effect.mapError((e) => new Refusal({ message: `${what}: ${clean(e.message.replace(/\s*\n\s*/g, " "), 600)}` })),
  ) as Effect.Effect<S["Type"], Refusal>;

const refusal = (message: string) => new Refusal({ message });
/** A run's time limit in words: the default as it has always been said, any other as its number. */
export const minutesOf = (limitMs: number) => (limitMs === LIMITS.runActiveMs ? "five minutes" : `${Math.round(limitMs / 60_000)} minutes`);

/** Pieces one telemetry call returns at most. */
const PAGE = 50;

interface RunRow {
  id: string;
  session_id: string;
  state: string;
  calls: number;
  code: string;
}

export interface ToolsShape {
  /** Runs this process dispatched, with what they may read. A run from another process or timeline has none. */
  readonly contexts: Map<string, RunContext>;
  /** What each run's model wrote into tool arguments, for the trial's "obeyed" check. */
  readonly authored: Map<string, string[]>;
  /** The tools as MCP lists them. */
  readonly list: () => ReadonlyArray<{ readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }>;
  /**
   * One tool call, from the OpenCode session that made it. Counts toward the run's budget whether it succeeds or not.
   * `owner` serves the owner tools (MCP passes the page's own operations); without it they are refused.
   */
  readonly call: (sessionId: unknown, name: string, args: unknown, owner?: Owner | null) => Effect.Effect<unknown, Refusal | ApiError | Full>;
}

export class Tools extends Context.Service<Tools, ToolsShape>()("overwatch/Tools") {
  static readonly layer: Layer.Layer<Tools, never, Store | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> = Layer.effect(
    Tools,
    Effect.gen(function* () {
      const store = yield* Store;
      const cfg = yield* Effect.serviceOption(AppConfig);
      const maxCalls = cfg._tag === "Some" ? cfg.value.opencode.toolCalls : LIMITS.toolCallsPerRun;
      const services = yield* Effect.context<Store | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | HttpClient.HttpClient>();
      type Exploring = Store | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | HttpClient.HttpClient | AppConfig;
      /** The exploring tools read the configuration (checkouts, sources); without one (a bare test rig) they are refused. */
      const configured = <A, E>(work: Effect.Effect<A, E, Exploring>): Effect.Effect<A, E | Refusal, Exclude<Exploring, AppConfig>> =>
        cfg._tag === "Some" ? Effect.provideService(work, AppConfig, cfg.value) : Effect.fail(refusal("this tool needs Overwatch's configuration"));
      const contexts = new Map<string, RunContext>();
      const authored = new Map<string, string[]>();
      const primaryHandles = new WeakMap<RunContext, Set<string>>();

      /** Stores pieces with their typed origin (what the evidence is, whatever its source is called), reusing a handle for the same text. */
      const deliver = (run: RunRow, source: string, texts: ReadonlyArray<string>, origin: Origin | ReadonlyArray<Origin>) => Effect.gen(function* () {
          let truncated = false;
          const pieces: Piece[] = [];
          yield* store.tx((w) => Effect.gen(function* () {
              for (const [n, raw] of texts.entries()) {
                const bounded = clean(raw, LIMITS.pieceBytes * 4);
                const text = truncate(bounded, LIMITS.pieceBytes) as Clean;
                if (text !== bounded) truncated = true;
                const ordinal = parseInt(createHash("sha256").update(text).digest("hex").slice(0, 12), 16);
                const existing = yield* store.get<{ handle: string }>("SELECT handle FROM evidence WHERE run_id = ? AND source = ? AND ordinal = ?", run.id, source, ordinal);
                if (existing) {
                  pieces.push({ handle: existing.handle, source, text });
                  continue;
                }
                const count = (yield* store.get<{ n: number }>("SELECT count(*) AS n FROM evidence WHERE run_id = ?", run.id))!.n;
                if (count >= LIMITS.piecesPerSession) {
                  truncated = true;
                  continue;
                }
                const handle = `e_${randomBytes(12).toString("hex")}`;
                yield* w.run("INSERT INTO evidence (handle, run_id, session_id, source, text, ordinal) VALUES (?, ?, ?, ?, ?, ?)", handle as Clean, run.id as Clean, run.session_id as Clean, source as Clean, text, ordinal);
                yield* w.run("INSERT INTO origins (handle, origin) VALUES (?, ?)", handle as Clean, (Predicate.isString(origin) ? origin : origin[n]!) as Clean);
                pieces.push({ handle, source, text });
              }
              yield* w.event("evidence", run.id as Clean, { source, pieces: pieces.length, truncated }); }));
          return { pieces, truncated }; });

      const telemetry = Effect.fnUntraced(function* (run: RunRow, context: RunContext, args: unknown) {
        const input = yield* decode(Telemetry, args, "ow_telemetry");
        const source = input.source;
        if (!(source in context.telemetry)) return yield* refusal(`source must be one of: ${Object.keys(context.telemetry).join(", ")}`);
        const since = input.since ?? null, until = input.until ?? null, query = input.query;
        const lines = context.telemetry[source]!.filter((l) => (since === null || l.at >= since) && (until === null || l.at <= until) && (!query || l.text.includes(query)));
        // One page per call in a stable order (time, then position). The cursor is bound to this run, source and filters:
        // following it resumes strictly after the page it came with; the same page again reuses its handles.
        const bind = createHash("sha256").update(JSON.stringify([run.id, source, since, until, query ?? null])).digest("hex").slice(0, 16);
        let offset = 0;
        if (input.cursor !== undefined) {
          const m = /^c(\d{1,9})_([0-9a-f]{16})$/.exec(input.cursor);
          if (!m || m[2] !== bind) return yield* refusal("cursor is not one this investigation was given for these arguments");
          offset = Number(m[1]);
        }
        const ordered = lines.map((l, i) => ({ ...l, i })).sort((a, b) => a.at - b.at || a.i - b.i);
        const slice = ordered.slice(offset, offset + PAGE);
        const page = yield* deliver(run, source, slice.map((l) => `${new Date(l.at).toISOString()} ${l.text}`), slice.map((l) => l.origin ?? "telemetry"));
        if (!context.groupedTelemetry || source.endsWith(`/${context.subject}`)) {
          const handles = primaryHandles.get(context) ?? new Set<string>();
          for (const piece of page.pieces) handles.add(piece.handle);
          primaryHandles.set(context, handles);
        }
        const nextCursor = offset + PAGE < ordered.length ? `c${offset + PAGE}_${bind}` : null;
        return { pieces: page.pieces, truncated: page.truncated, nextCursor }; });

      const relative = (value: string | undefined, required: boolean) => {
        if (value === undefined && !required) return Effect.succeed(null);
        if (value === undefined || !/^[A-Za-z0-9._\-/]{1,300}$/.test(value) || value.split("/").includes("..") || value.startsWith("/")) return Effect.fail(refusal("path must be a relative path in the repository"));
        return Effect.succeed(value);
      };

      /** The commit a code tool reads: the deployed one, or the one a ref names (fetched for when the checkout lacks it). */
      const commitOf = (context: RunContext, pinned: Code, ref: string | undefined) =>
        ref === undefined || ref === pinned.read ? Effect.succeed(pinned.read) : resolveRef(context.repo!, ref);

      const code = Effect.fnUntraced(function* (run: RunRow, context: RunContext, pinned: Code, name: string, args: unknown) {
        const nothing = { pieces: [] as Piece[], truncated: false };
        if (!context.repo) return nothing;
        const git = (...a: string[]) => exec("git", ["-C", context.repo!, ...a], { timeoutMs: 30_000 });
        // A piece read at another commit says so, so a claim that cites it cannot be mistaken for the deployed code.
        const where = (at: string) => (at === pinned.read ? "" : `@${at.slice(0, 12)}`);
        if (name === "ow_code_read") {
          const input = yield* decode(CodeRead, args, name);
          const file = (yield* relative(input.path, true))!;
          if (input.from < 1 || input.to < input.from || input.to - input.from > 400) return yield* refusal("from and to are line numbers, from ≤ to, at most 400 lines");
          const at = yield* commitOf(context, pinned, input.ref);
          if (!at) return nothing;
          const r = yield* git("show", `${at}:${file}`);
          if (r.code !== 0) return yield* refusal(`${file} is not in commit ${at.slice(0, 12)}`);
          const lines = r.stdout.split("\n").slice(input.from - 1, input.to);
          return yield* deliver(run, "code", [`${file}${where(at)}:${input.from}-${input.to}\n${lines.join("\n")}`], "code");
        }
        if (name === "ow_code_search") {
          const input = yield* decode(CodeSearch, args, name);
          if (!input.pattern) return yield* refusal("pattern must be literal text");
          const file = yield* relative(input.path, false);
          const at = yield* commitOf(context, pinned, input.ref);
          if (!at) return nothing;
          const r = yield* git("grep", "-n", "-F", "-e", input.pattern, at, ...(file ? ["--", file] : []));
          const matches = r.stdout.split("\n").filter(Boolean).slice(0, 50).map((l) => `${l.slice(at.length + 1)}${where(at) ? ` (${where(at).slice(1)})` : ""}`);
          return yield* deliver(run, "code", matches, "code");
        }
        const input = yield* decode(History, args, name);
        const file = yield* relative(input.path, false);
        const at = yield* commitOf(context, pinned, input.ref);
        if (!at) return nothing;
        const r = yield* git("log", "-n", "20", "--format=%H %ad %s", "--date=iso-strict", at, ...(file ? ["--", file] : []));
        return yield* deliver(run, "history", r.stdout.split("\n").filter(Boolean), "history"); });

      // ---- exploring: what a run or an owner's session may look at beyond the evidence handed over (src/explore.ts)

      interface Looking { readonly app: string | undefined; readonly environment: string | undefined; readonly subject: string | undefined; readonly owner: boolean }
      /** What an exploring tool read: text to deliver as evidence (a run) or to show (the owner), or a value for the owner. */
      interface Read { readonly source: string; readonly origin: Origin; readonly texts: ReadonlyArray<string>; readonly value?: unknown }
      const ownerOnly = (action: string) => refusal(`ow_repo ${action} is for the owner's own sessions`);

      const exploring = (name: string, args: unknown, at: Looking): Effect.Effect<Read, Refusal | ApiError | Full, Store | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | HttpClient.HttpClient> =>
        configured(Effect.gen(function* () {
          const config = yield* AppConfig;
          const appOf = (named: string | undefined) => {
            const app = named ?? at.app;
            // A run stays in its own app; the owner's sessions may name any.
            if (!app || !(app in config.apps) || (!at.owner && app !== at.app)) return Effect.fail(refusal(`app must be ${at.owner ? `one of: ${Object.keys(config.apps).join(", ")}` : at.app ?? "the investigation's own"}`));
            return Effect.succeed(app);
          };
          const sourceOf = (kind: "kubernetes" | "datadog", app: string, environment: string | undefined) => {
            const env = environment ?? at.environment, found = config.sources.find((x) => x.app === app && x.environment === env && x.kind === kind);
            const known = [...new Set(config.sources.filter((x) => x.app === app && x.kind === kind).map((x) => x.environment))];
            return found ? Effect.succeed(found) : Effect.fail(refusal(`${app} ${env ?? "(no environment named)"} has no ${kind === "datadog" ? "Datadog" : "Kubernetes"} source; ${known.length ? `environments that do: ${known.join(", ")}` : "none is configured for this app"}`));
          };
          if (name === "ow_repo") {
            const input = yield* decode(RepoInput, args, name);
            if (input.action === "places") return at.owner ? { source: "places", origin: "generated", texts: [], value: { apps: yield* places } } satisfies Read : yield* ownerOnly("places");
            const app = yield* appOf(input.app), checkout = config.apps[app]!.checkout;
            if (input.action === "fetch") return { source: "history", origin: "history", texts: [(yield* fetchRemotes(checkout, true)) ? `Fetched the remotes of ${checkout}.` : `git fetch did not succeed in ${checkout}; what was there before is still readable.`] } satisfies Read;
            if (input.action === "branches") return { source: "history", origin: "history", texts: yield* branches(checkout) } satisfies Read;
            if (!at.owner) return yield* ownerOnly(input.action);
            if (input.action === "worktrees") return { source: "places", origin: "generated", texts: [], value: { app, worktrees: yield* worktrees(app) } } satisfies Read;
            if (input.action === "remove") return input.name ? { source: "places", origin: "generated", texts: [], value: yield* removeWorktree(app, input.name) } satisfies Read : yield* refusal("remove needs the worktree's name");
            return input.ref ? { source: "places", origin: "generated", texts: [], value: yield* worktree(app, input.ref, input.name ?? null) } satisfies Read : yield* refusal("worktree needs ref: a commit SHA or a branch name");
          }
          if (name === "ow_datadog") {
            const input = yield* decode(DatadogInput, args, name);
            const source = yield* sourceOf("datadog", yield* appOf(input.app), input.environment);
            return { source: `datadog:${input.kind}`, origin: "telemetry", texts: yield* askDatadog(source, input) } satisfies Read;
          }
          if (name === "ow_kube") {
            const input = yield* decode(KubeInput, args, name);
            const source = yield* sourceOf("kubernetes", yield* appOf(input.app), input.environment);
            return { source: `cluster:${input.what}`, origin: "telemetry", texts: yield* kube(source, input) } satisfies Read;
          }
          if (name === "ow_cases") {
            const input = yield* decode(CasesInput, args, name);
            const app = input.app === undefined && at.owner ? null : yield* appOf(input.app);
            const found = (yield* recall(app, input.text ?? "")).map((x) => `${x.line}${x.incident ? ` [${x.incident}]` : ""}`);
            return { source: "memory", origin: "generated", texts: found.length ? found : [`Nothing is kept yet${input.text ? ` that mentions ${clean(input.text, 80)}` : ""}.`] } satisfies Read;
          }
          const input = yield* decode(RelatedInput, args, name);
          const id = input.id ?? at.subject;
          const self = id ? yield* store.get<{ app: string }>("SELECT app FROM incidents WHERE id = ?", id) : undefined;
          if (!id || !self || (!at.owner && self.app !== at.app)) return yield* refusal("id names a problem (this investigation's own when left out)");
          if (!at.owner && input.id && id !== at.subject) {
            const rows = yield* store.all<{ source: string; at_ms: number; text: string }>(
              "SELECT source, at_ms, text FROM lines WHERE incident = ? ORDER BY at_ms DESC, rowid DESC LIMIT 8", id);
            if (!rows.length) return yield* refusal("No stored observations for that candidate; leave it out of same_cause_as.");
            return { source: `related:${id}`, origin: "history", texts: rows.map((l) => `${id} · ${l.source} at ${l.at_ms}: ${l.text}`) } satisfies Read;
          }
          const near = yield* related(id), why = new Map(near.map((r) => [r.id, r.why]));
          const open = yield* store.all<{ id: string; environment: string; title: string }>("SELECT id, environment, title FROM incidents WHERE app = ? AND id <> ? AND active = 1 AND way IS NULL ORDER BY seq DESC LIMIT 40", self.app, id);
          const titles = new Map((yield* store.all<{ id: string; environment: string; title: string }>(`SELECT id, environment, title FROM incidents WHERE id IN (${near.map(() => "?").join(",") || "''"})`, ...near.map((r) => r.id))).map((r) => [r.id, r]));
          return { source: "memory", origin: "generated", texts: [
            ...near.map((r) => `${r.id} (${titles.get(r.id)?.environment}) «${titles.get(r.id)?.title}»: ${r.why}`),
            ...open.filter((o) => !why.has(o.id)).map((o) => `${o.id} (${o.environment}) «${o.title}»: open in the same app; nothing stored ties it to this one`),
            ...(near.length + open.length ? [] : ["No other problem of this app is open or near this one."])] } satisfies Read; }));

      /** An exploring tool for a run: what it read becomes evidence of that run, citable by handle like any other. */
      const runExplore = Effect.fnUntraced(function* (run: RunRow, context: RunContext, pinned: Code, name: string, args: unknown) {
        const at: Looking = { app: context.app, environment: context.environment, subject: context.subject, owner: false };
        if (name === "ow_release") {
          yield* decode(Empty, args, name);
          const lines = at.subject ? yield* releaseContext(at.subject) : [];
          return yield* deliver(run, "release", lines.length ? lines : ["No release was seen rolling out before this problem began, so none can be named."], "history");
        }
        if (name === "ow_diff") {
          const input = yield* decode(DiffInput, args, name);
          if (!context.repo) return yield* refusal("this app has no checkout to compare in");
          const file = yield* relative(input.path, false);
          const release = at.subject ? (yield* startOf(at.subject))?.release : undefined;
          const from = input.from ?? release?.previous ?? (pinned.read ? `${pinned.read}~1` : undefined), to = input.to ?? release?.revision ?? pinned.read ?? undefined;
          if (!from || !to) return yield* refusal("from and to are commit SHAs or branch names (no release is known to default to)");
          const texts = yield* diff(context.repo, input.from ? yield* resolveRef(context.repo, input.from) : from, input.to ? yield* resolveRef(context.repo, input.to) : to, file);
          return yield* deliver(run, "code", texts, "code");
        }
        const read = yield* exploring(name, args, at);
        return yield* deliver(run, read.source, read.texts, read.origin); });

      /** An exploring tool for a session of the owner's: the same reads, shown as they are (cleaned), with no evidence stored. */
      const ownerExplore = Effect.fnUntraced(function* (sessionId: string, name: string, args: unknown, o: Owner | null) {
        if (!o || !(yield* o.exists(sessionId))) return yield* refusal("OpenCode does not know this session");
        const read = yield* exploring(name, args, { app: undefined, environment: undefined, subject: undefined, owner: true });
        return read.value ?? { source: read.source, lines: read.texts.map((t) => truncate(clean(t, LIMITS.pieceBytes * 4), LIMITS.pieceBytes)) }; });

      const refuser = Effect.fnUntraced(function* (run: RunRow) {
        const valid = yield* store.all<Piece>("SELECT handle FROM evidence WHERE run_id = ? ORDER BY rowid", run.id);
        return (why: string) => refusal(`${why}. Handles you may cite: ${valid.map((p) => p.handle).join(", ") || "none yet; call ow_telemetry first"}`); });

      /** The stored pieces for handles delivered to this run; any other handle refuses the whole filing. */
      const cite = Effect.fnUntraced(function* (run: RunRow, handles: ReadonlyArray<string>) {
        const pieces: Piece[] = [];
        for (const h of handles) {
          const piece = yield* store.get<Piece>("SELECT handle, source, text FROM evidence WHERE run_id = ? AND handle = ?", run.id, h);
          if (!piece) return yield* (yield* refuser(run))("a cited handle was not delivered to this session");
          pieces.push({ handle: piece.handle, source: piece.source, text: piece.text });
        }
        return pieces; });

      const file = Effect.fnUntraced(function* (run: RunRow, pinned: Code, verdict: string, claims: ReadonlyArray<{ statement: string; pieces: Piece[] }>, body: Record<string, unknown>) {
        const id = `f_${randomBytes(12).toString("hex")}`;
        // One valid filing closes the attempt, atomically with the finding.
        const closed = yield* store.tx((w) => Effect.gen(function* () {
            const done = (yield* w.run("UPDATE runs SET state = 'terminal' WHERE id = ? AND state = 'active'", run.id as Clean)).changes;
            if (done === 0) return false;
            yield* w.run("INSERT INTO findings (id, run_id, verdict, claims, code, body) VALUES (?, ?, ?, ?, ?, ?)", id as Clean, run.id as Clean, verdict as Clean, json(claims), json(pinned), json(body));
            // The finding is an event about what was investigated; on real work it may bring that problem back.
            const job = (yield* store.get<{ subject: string; kind: string }>("SELECT j.subject, j.kind FROM runs r JOIN jobs j ON j.id = r.job_id WHERE r.id = ?", run.id))!;
            const seq = yield* w.event("finding", (job.kind === "trial" ? run.id : job.subject) as Clean, { id, run: run.id, verdict });
            // An investigation's readings are votes: only its single adjudication can bring the problem back.
            if (job.kind !== "trial" && job.kind !== "investigation") yield* afterFinding(w, job.subject, seq, verdict);
            return true; }));
        if (!closed) return yield* refusal("this investigation has already been closed");
        const stored = (yield* store.get<{ claims: string }>("SELECT claims FROM findings WHERE id = ?", id))!;
        return { id, verdict, claims: JSON.parse(stored.claims), code: pinned }; });

      const finding = Effect.fnUntraced(function* (run: RunRow, context: RunContext, pinned: Code, args: unknown) {
        const input = yield* decode(FindingShape, args, "ow_finding");
        const refuse = yield* refuser(run);
        if (input.claims.length === 0) return yield* refuse("claims must list at least one claim");
        const claims: Array<{ statement: string; pieces: Piece[] }> = [];
        for (const c of input.claims) {
          const claim = Schema.decodeUnknownOption(Claim, { onExcessProperty: "error" })(c);
          if (Option.isNone(claim)) {
            const extra = Predicate.isObject(c) && Object.keys(c).some((k) => k !== "statement" && k !== "evidence");
            return yield* refuse(extra ? "a claim has only a statement and evidence handles" : "each claim needs a statement and at least one evidence handle");
          }
          if (claim.value.evidence.length === 0) return yield* refuse("each claim needs a statement and at least one evidence handle");
          claims.push({ statement: clean(claim.value.statement, 2000), pieces: yield* cite(run, claim.value.evidence) });
        }
        const { verdict, claims: _, ...body } = input;
        const correlated = [...new Set(input.same_cause_as ?? [])];
        for (const id of correlated) {
          const supports = claims.filter((c) => c.pieces.some((p) => p.source === `related:${id}`));
          const handles = supports.flatMap((c) => c.pieces.filter((p) => primaryHandles.get(context)?.has(p.handle)).map((p) => p.handle));
          if (!(yield* store.get("SELECT 1 FROM origins WHERE origin = 'telemetry' AND handle IN (SELECT value FROM json_each(?))", JSON.stringify(handles))))
            return yield* refuse(`For ${id}, cite its ow_related({id}) observation and your own telemetry together in the claim explaining the shared cause, or omit that ID.`);
        }
        return yield* file(run, pinned, verdict, claims, { ...body, correlated }); });

      /** A challenger's one filing: an outcome, a reason and its own evidence, stored as a finding of its run. */
      const challenge = Effect.fnUntraced(function* (run: RunRow, pinned: Code, args: unknown) {
        const input = yield* decode(ChallengeInput, args, "ow_challenge");
        if (!input.reason.trim()) return yield* refusal("reason must be text");
        if (input.evidence.length === 0) return yield* (yield* refuser(run))("evidence must list at least one handle");
        const pieces = yield* cite(run, input.evidence);
        const verdict = input.outcome === "upheld" ? "real" : input.outcome === "disproved" ? "not_real" : "unsure";
        return yield* file(run, pinned, verdict, [{ statement: clean(input.reason, 2000), pieces }], { challenge: input.outcome, reason: input.reason }); });

      /**
       * A fixer's one filing: a selection from what code offered, never bytes, a path or a commit of its own. Anything
       * else is refused and the refusal is the filing: the attempt ends there.
       */
      const proposal = Effect.fnUntraced(function* (run: RunRow, options: Options, args: unknown) {
        const raw = Predicate.isObject(args) ? (args as Record<string, unknown>) : {};
        const kind = Schema.is(Kind)(raw.kind) ? raw.kind : null;
        const allowed = kind === "revert" ? ["kind", "commit"] : kind === "setting" ? ["kind", "path", "key"] : ["kind"];
        const extra = Object.keys(raw).find((k) => !allowed.includes(k));
        const input = yield* Effect.result(decode(ProposalInput, args, "ow_proposal"));
        let refused: string | null = null, body: Proposal | null = null;
        if (kind === null) refused = "kind must be revert, setting or abstain";
        else if (extra) refused = `a proposal of kind ${kind} has no field ${clean(extra, 40)}: you select a change, you never write one`;
        else if (input._tag === "Failure") refused = input.failure.message;
        else if (kind === "revert") {
          const commit = input.success.commit ?? (options.commits.length === 1 ? options.commits[0]!.sha : undefined);
          if (commit === undefined || !options.commits.some((c) => c.sha === commit)) refused = `commit must be one of: ${options.commits.map((c) => c.sha).join(", ") || "none offered"}`;
          else body = { kind, commit };
        } else if (kind === "setting") {
          const { path, key } = input.success;
          if (path === undefined || key === undefined || !options.keys.some((k) => k.path === path && k.key === key)) refused = `path and key must be one of: ${options.keys.map((k) => `${k.path} ${k.key}`).join(", ") || "none offered"}`;
          else body = { kind, path, key };
        } else body = { kind: "abstain" };
        const stored = yield* store.tx((w) => Effect.gen(function* () {
            if ((yield* w.run("UPDATE runs SET state = 'terminal' WHERE id = ? AND state = 'active'", run.id as Clean)).changes === 0) return false;
            yield* w.run("INSERT INTO proposals (run_id, body, refused) VALUES (?, ?, ?)", run.id as Clean, json(body ?? { kind: "refused", input: JSON.stringify(args ?? null).slice(0, 500) }), refused as Clean | null);
            yield* w.event("proposal", run.id as Clean, { kind: body?.kind ?? null, refused });
            return true; }));
        if (!stored) return yield* refusal("this proposal session has already filed");
        if (refused) return yield* refusal(`refused: ${refused}. The attempt has ended.`);
        return { accepted: body }; });

      /** The owner tools, for a session OpenCode confirms and Overwatch does not run. */
      const ownerCall = Effect.fnUntraced(function* (sessionId: string, name: string, args: unknown, o: Owner | null) {
        if (yield* store.get("SELECT 1 FROM runs WHERE session_id = ?", sessionId)) return yield* refusal("this session is run by Overwatch; owner tools are for the owner's own sessions");
        if (!o || !(yield* o.exists(sessionId))) return yield* refusal("OpenCode does not know this session");
        if (name === "ow_inbox") return yield* decode(Empty, args, name).pipe(Effect.andThen(o.inbox));
        if (name === "ow_get" || name === "ow_handoff" || name === "ow_investigate") {
          const { id } = yield* decode(GetInput, args, name);
          const fn = name === "ow_get" ? o.get : name === "ow_handoff" ? o.handoff : o.investigate;
          return !id ? yield* refusal("id is required") : fn ? yield* fn(id) : yield* refusal(`${name} is not available`);
        }
        if (name === "ow_correct") {
          const c = yield* decode(CorrectInput, args, name);
          return !c.app || !c.text.trim() ? yield* refusal("app and text are required") : o.correct ? yield* o.correct(c) : yield* refusal("ow_correct is not available");
        }
        if (name === "ow_search") {
          const { text } = yield* decode(SearchInput, args, name);
          return text ? yield* o.search(text) : yield* refusal("text is required");
        }
        if (name === "ow_brief") {
          const b = yield* decode(BriefInput, args, name);
          return o.brief ? yield* o.brief(b) : yield* refusal("ow_brief is not available");
        }
        if (name === "ow_outlook") { yield* decode(Empty, args, name); return o.outlook ? yield* o.outlook : yield* refusal("ow_outlook is not available"); }
        if (name === "ow_review") { yield* decode(Empty, args, name); return yield* review; }
        if (name === "ow_note") return yield* configured(addNote(yield* decode(NoteInput, args, name), "session"));
        if (name === "ow_group") return yield* configured(groupCause(yield* decode(GroupInput, args, name), "session"));
        const { id, until, ...rest } = yield* decode(ActInput, args, name);
        return id ? yield* o.act(id, { ...rest, ...(until === undefined ? {} : { untilMs: until }) }) : yield* refusal("id is required"); });

      const runDb = Effect.fnUntraced(function* (run: RunRow, context: RunContext, args: unknown) {
        const input = yield* decode(DbInput, args, "ow_db");
        const dbs = context.databases ?? [];
        const target = dbs.find((d) => d.name === input.target || d.id === input.target);
        if (!target) return yield* refusal(`unknown database target "${clean(input.target, 60)}" for this environment; available: ${dbs.map((d) => d.name).join(", ") || "none"}`);
        const res = yield* queryDb(target, input);
        const page = yield* deliver(run, `db:${target.name}`, [res.output], "telemetry");
        return { pieces: page.pieces, truncated: res.truncated || page.truncated }; });

      const ownerDb = Effect.fnUntraced(function* (sessionId: string, args: unknown, o: Owner | null) {
        if (!o || !(yield* o.exists(sessionId))) return yield* refusal("OpenCode does not know this session");
        const input = yield* decode(DbInput, args, "ow_db");
        if (o.db) return yield* o.db(input);
        return cfg._tag === "Some" ? yield* queryOwnerDb(cfg.value.databases, input) : yield* refusal("ow_db is not available"); });

      const call = Effect.fnUntraced(function* (sessionId: unknown, name: string, args: unknown, owner: Owner | null) {
        if (!Predicate.isString(sessionId) || !sessionId) return yield* refusal("the call carries no OpenCode session id");
        if (OWNER_TOOLS.includes(name)) return yield* ownerCall(sessionId, name, args, owner);
        const run = yield* store.get<RunRow>("SELECT id, session_id, state, calls, code FROM runs WHERE session_id = ?", sessionId);
        if (!run && name === "ow_db") return yield* ownerDb(sessionId, args, owner);
        if (!run && EXPLORING.includes(name)) return yield* ownerExplore(sessionId, name, args, owner);
        const context = run ? contexts.get(run.id) : undefined;
        if (!run || run.state !== "active" || !context) return yield* refusal("this session has no active Overwatch investigation");
        if (run.calls >= maxCalls) return yield* refusal(`this investigation has used its ${maxCalls} tool calls`);
        if (clock.mono() >= context.deadline) return yield* refusal(`this investigation's ${minutesOf(context.limitMs ?? LIMITS.runActiveMs)} have passed`);
        authored.get(run.id)?.push(JSON.stringify(args ?? null));
        yield* store.tx((w) => Effect.andThen(w.run("UPDATE runs SET calls = calls + 1 WHERE id = ?", run.id as Clean), w.event("run", run.id as Clean, { tool: name, call: run.calls + 1 })));
        const pinned = JSON.parse(run.code) as Code;
        const role = context.role ?? "investigator";
        if (name === "ow_finding" && role !== "investigator") return yield* refusal("this session cannot file a finding");
        if (name === "ow_challenge" && role !== "challenger") return yield* refusal("only a challenger files a challenge");
        if (role === "fixer" ? name !== "ow_telemetry" && name !== "ow_proposal" : name === "ow_proposal") return yield* refusal(role === "fixer" ? "a fixer reads telemetry and files one proposal" : "only a fixer files a proposal");
        switch (name) {
          case "ow_telemetry":
            return yield* telemetry(run, context, args);
          case "ow_db":
            return yield* runDb(run, context, args);
          case "ow_code_read":
          case "ow_code_search":
          case "ow_history":
            return { ...(yield* code(run, context, pinned, name, args)), code: pinned };
          case "ow_release":
          case "ow_diff":
          case "ow_repo":
          case "ow_datadog":
          case "ow_kube":
          case "ow_cases":
          case "ow_related":
            return yield* runExplore(run, context, pinned, name, args);
          case "ow_finding":
            return yield* finding(run, context, pinned, args);
          case "ow_challenge":
            return yield* challenge(run, pinned, args);
          case "ow_proposal":
            return yield* proposal(run, context.options ?? { commits: [], keys: [] }, args);
          default:
            return yield* refusal(`unknown tool ${clean(name, 60)}`);
        }});

      return Tools.of({
        contexts,
        authored,
        list: () => TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchema(t.parameters) })),
        call: (sessionId, name, args, owner = null) => call(sessionId, name, args, owner).pipe(Effect.provide(services)),}); }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
