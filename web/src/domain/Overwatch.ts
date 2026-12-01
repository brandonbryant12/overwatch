/**
 * What the page reads of the service's JSON (docs/plans/simple-core-interfaces.md), as Schemas. Each Struct names only
 * the fields the page shows; anything else the service sends is dropped on decode. A field the service may leave out
 * or send as null is `Maybe`, so a page fixture that sends less still decodes.
 */
import { Schema } from "effect";
import { CommitSummary, HandoffBundle, LensReply, LensSpec } from "./Lens.ts";

export { CommitSummary, HandoffBundle, LensReply, LensSpec };

const Maybe = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema));

export const Way = Schema.Struct({
  kind: Schema.String,
  seq: Schema.Number,
  untilMs: Maybe(Schema.Number),
  when: Maybe(Schema.String),
  reason: Maybe(Schema.String),
});
export type Way = typeof Way.Type;

export const Incident = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** A model's plain-language name for the problem and what is happening, when an investigation or AI lens gave one. */
  headline: Maybe(Schema.String),
  summary: Maybe(Schema.String),
  count: Schema.Number,
  exact: Schema.Boolean,
  severity: Schema.String,
  app: Schema.String,
  environment: Schema.String,
  active: Schema.Boolean,
  group: Maybe(Schema.String),
  /** Raised into Needs you until it is put away or lowered: by the owner, or by Overwatch with `raisedWhy`. */
  raised: Maybe(Schema.Boolean),
  raisedWhy: Maybe(Schema.String),
  /** The release it was first seen after, and the pull request of the commit the evidence points at most. */
  since: Maybe(Schema.Struct({ seq: Schema.Number, revision: Schema.String, afterMs: Maybe(Schema.Number), pull: Maybe(Schema.Number) })),
  /** The latest pull request made for it, and how far that has got. */
  pull: Maybe(Schema.Struct({ number: Schema.Number, state: Schema.String, shipped: Schema.Boolean, outcome: Maybe(Schema.String) })),
  decidedSeq: Maybe(Schema.Number),
  way: Maybe(Way),
  returned: Maybe(Schema.Struct({
    code: Schema.String,
    reason: Schema.String,
    seq: Maybe(Schema.Number),
    causeSeq: Maybe(Schema.Number),
  })),
  seenSeq: Maybe(Schema.Number),
  firstSeq: Schema.Number,
  lastSeq: Schema.Number,
  firstMs: Schema.Number,
  lastMs: Schema.Number,
  // An hour the service has no count for can be null; it is drawn as none.
  spark: Schema.Array(Schema.NullOr(Schema.Number)),
});
export type Incident = typeof Incident.Type;

export const Reading = Schema.Struct({
  source: Schema.String,
  reading: Schema.String,
  state: Maybe(Schema.String),
  okMs: Schema.NullOr(Schema.Number),
});

export const EnvPolicy = Schema.Struct({
  investigate: Maybe(Schema.Boolean),
  readings: Maybe(Schema.Number),
  notify: Maybe(Schema.Boolean),
  critical: Maybe(Schema.Boolean),
  fixMode: Maybe(Schema.String),
  genUi: Maybe(Schema.Boolean),
  databases: Maybe(Schema.Array(Schema.String)),
});
export type EnvPolicy = typeof EnvPolicy.Type;

export const Environment = Schema.Struct({
  app: Schema.String,
  environment: Schema.String,
  subject: Schema.String,
  health: Schema.String,
  readings: Schema.Array(Reading),
  freshForMs: Schema.Number,
  excluded: Schema.Array(Schema.String),
  policy: Maybe(EnvPolicy),
});
export type Environment = typeof Environment.Type;

export const Source = Schema.Struct({
  id: Schema.String,
  subject: Schema.String,
  app: Schema.String,
  environment: Schema.String,
  kind: Schema.String,
  checkpointMs: Maybe(Schema.Number),
  failure: Maybe(Schema.String),
  suspended: Schema.Boolean,
  fix: Maybe(Schema.String),
});
export type Source = typeof Source.Type;

export const Inbox = Schema.Struct({
  groups: Schema.Struct({
    needsYou: Schema.Array(Schema.String),
    new: Schema.Array(Schema.String),
    working: Schema.Array(Schema.String),
    quiet: Schema.Array(Schema.String),
  }),
});
export type Inbox = typeof Inbox.Type;

export const Forecast = Schema.Struct({
  source: Schema.String,
  resource: Schema.String,
  unit: Maybe(Schema.String),
  limit: Schema.Number,
  state: Schema.String,
  reason: Maybe(Schema.String),
  asOfMs: Schema.NullOr(Schema.Number),
  etaMinutes: Maybe(Schema.Number),
  samples: Maybe(Schema.Number),
  ratePerMinute: Maybe(Schema.Number),
  intervalMs: Schema.Number,
});
export type Forecast = typeof Forecast.Type;

export const Comparison = Schema.Struct({
  app: Schema.String,
  staging: Schema.String,
  state: Schema.String,
  reason: Maybe(Schema.String),
  stagingRevision: Maybe(Schema.String),
  productionRevision: Maybe(Schema.String),
  stagingCount: Maybe(Schema.Number),
  productionCount: Maybe(Schema.Number),
});
export type Comparison = typeof Comparison.Type;

export const Outlook = Schema.Struct({
  forecasts: Schema.Array(Forecast),
  comparisons: Schema.Array(Comparison),
  commits: Maybe(Schema.Array(CommitSummary)),
});
export type Outlook = typeof Outlook.Type;

export const Job = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  subject: Schema.String,
  state: Schema.String,
  sessionId: Maybe(Schema.String),
  reason: Maybe(Schema.String),
  verdict: Maybe(Schema.String),
  seq: Maybe(Schema.Number),
});
export type Job = typeof Job.Type;

export const SnapshotFix = Schema.Struct({
  id: Schema.String,
  incident: Schema.String,
  state: Schema.String,
  seq: Schema.Number,
  prUrl: Maybe(Schema.String),
});
export type SnapshotFix = typeof SnapshotFix.Type;

/** A cause several problems share: made by Overwatch from stored facts, or named by an agent, a session or the owner. */
export const SharedCause = Schema.Struct({
  id: Schema.String,
  app: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  origin: Schema.String,
  kind: Schema.String,
  members: Schema.Array(Schema.String),
  open: Schema.Boolean,
  turns: Maybe(Schema.Array(Schema.Struct({ text: Schema.String, state: Schema.String, answer: Maybe(Schema.String), reason: Maybe(Schema.String), reads: Maybe(Schema.Number) }))),
});
export type SharedCause = typeof SharedCause.Type;

/** One thing kept from before: the owner's context on a problem, a lesson, or an outcome Overwatch observed. */
export const Note = Schema.Struct({
  seq: Schema.Number,
  app: Schema.String,
  incident: Maybe(Schema.String),
  origin: Schema.String,
  kind: Schema.String,
  text: Schema.String,
  atMs: Schema.Number,
});
export type Note = typeof Note.Type;

/** A finished investigation, in a few fields. */
export const Case = Schema.Struct({
  jobId: Schema.String,
  incident: Schema.String,
  app: Schema.String,
  environment: Schema.String,
  title: Schema.String,
  headline: Maybe(Schema.String),
  verdict: Schema.String,
  observed: Maybe(Schema.Boolean),
  cause: Maybe(Schema.String),
  atMs: Maybe(Schema.Number),
});
export type Case = typeof Case.Type;

export const Snapshot = Schema.Struct({
  seq: Schema.Number,
  atMs: Schema.Number,
  paused: Maybe(Schema.String),
  pausedFix: Maybe(Schema.String),
  environments: Schema.Array(Environment),
  sources: Schema.Array(Source),
  incidents: Schema.Array(Incident),
  inbox: Inbox,
  coverage: Schema.Array(Schema.Struct({
    source: Schema.String,
    reading: Schema.String,
    toMs: Schema.Number,
    state: Schema.String,
    missed: Maybe(Schema.Number),
  })),
  metrics: Schema.Array(Schema.Struct({ source: Schema.String, name: Schema.String, value: Schema.Number, breach: Schema.Boolean })),
  /** Patterns across the last week's problems: what keeps coming back, files behind several problems, and so on. */
  review: Maybe(Schema.Struct({
    recurring: Schema.Array(Schema.Struct({ id: Schema.String, returns: Schema.Number, days: Schema.Number })),
    files: Schema.Array(Schema.Struct({ app: Schema.String, path: Schema.String, problems: Schema.Array(Schema.String) })),
    releases: Schema.Array(Schema.Struct({ seq: Schema.Number, app: Schema.String, environment: Schema.String, revision: Schema.String, problems: Schema.Array(Schema.String) })),
    fixes: Schema.Array(Schema.Struct({ incident: Schema.String, url: Schema.String, number: Schema.Number, state: Schema.String })),
    slower: Schema.Array(Schema.Struct({ incident: Schema.String, resource: Schema.String, kind: Schema.String, beforeP95: Maybe(Schema.Number), afterP95: Maybe(Schema.Number), revision: Schema.String })),
  })),
  pendingReviews: Maybe(Schema.Array(Schema.Struct({ jobId: Schema.String, subject: Schema.String, verdict: Schema.String, grouped: Maybe(Schema.Number), atMs: Maybe(Schema.Number) }))),
  workGroups: Maybe(Schema.Array(Schema.Struct({ lead: Schema.String, members: Schema.Array(Schema.String), causes: Schema.Array(Schema.String) }))),
  sharedCauses: Maybe(Schema.Array(SharedCause)),
  knowledge: Maybe(Schema.Struct({ notes: Schema.Array(Note), cases: Schema.Array(Case) })),
  deploys: Schema.Array(Schema.Struct({
    app: Schema.String, environment: Schema.String, revision: Schema.String, previous: Maybe(Schema.String), seq: Schema.Number, atMs: Maybe(Schema.Number),
    /** What the rollout contained, once the checkout has been read: how many commits, their pull requests, and how many problems started after it. */
    release: Maybe(Schema.Struct({ state: Schema.String, kind: Maybe(Schema.String), commits: Schema.Number, pulls: Schema.Array(Schema.Number), started: Schema.Number })),
  })),
  outlook: Maybe(Outlook),
  causes: Schema.Array(Schema.Struct({ kind: Schema.String, sources: Schema.Array(Schema.String), fix: Maybe(Schema.String) })),
  jobs: Maybe(Schema.Array(Job)),
  fixes: Maybe(Schema.Array(SnapshotFix)),
});
export type Snapshot = typeof Snapshot.Type;

/** A decision's answer: the state after it, and the action's position. */
export const Decided = Schema.Struct({
  ...Snapshot.fields,
  action: Schema.Struct({ seq: Schema.NullOr(Schema.Number) }),
});
export type Decided = typeof Decided.Type;

/** A heartbeat: the service is there, and its clock. */
export const Heartbeat = Schema.Struct({ atMs: Schema.optional(Schema.Number) });

export const Piece = Schema.Struct({
  handle: Schema.String,
  source: Schema.String,
  text: Schema.String,
  origin: Maybe(Schema.String),
});
export type Piece = typeof Piece.Type;

export const Challenge = Schema.Struct({
  outcome: Maybe(Schema.String),
  reason: Maybe(Schema.String),
  pieces: Maybe(Schema.Array(Piece)),
});

export const InvestigationResult = Schema.Struct({
  verdict: Schema.String,
  planned: Schema.Number,
  counts: Maybe(Schema.Struct({
    real: Schema.optional(Schema.Number),
    not_real: Schema.optional(Schema.Number),
    unsure: Schema.optional(Schema.Number),
    missing: Schema.optional(Schema.Number),
  })),
  challenge: Maybe(Challenge),
  observed: Maybe(Schema.Boolean),
  observations: Maybe(Schema.Number),
  readings: Schema.Array(Schema.Struct({
    slot: Schema.Union([Schema.Number, Schema.String]),
    verdict: Maybe(Schema.String),
    findingId: Maybe(Schema.String),
    reason: Maybe(Schema.String),
  })),
});
export type InvestigationResult = typeof InvestigationResult.Type;

export const Finding = Schema.Struct({
  subject: Maybe(Schema.String), jobId: Maybe(Schema.String),
  id: Schema.String,
  verdict: Schema.String,
  claims: Maybe(Schema.Array(Schema.Struct({ statement: Schema.String, pieces: Maybe(Schema.Array(Piece)) }))),
  body: Maybe(Schema.Struct({
    title: Maybe(Schema.String),
    summary: Maybe(Schema.String),
    impact: Maybe(Schema.String),
    next_check: Maybe(Schema.String),
    cause: Maybe(Schema.String),
    ruled_out: Maybe(Schema.Array(Schema.String)),
    not_checked: Maybe(Schema.Array(Schema.String)),
    challenge: Schema.optional(Schema.Unknown),
  })),
});
export type Finding = typeof Finding.Type;

export const Fix = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  reason: Maybe(Schema.String),
  host: Maybe(Schema.String),
  action: Maybe(Schema.Struct({ label: Schema.String, effect: Schema.String })),
  deployed: Maybe(Schema.String),
  previous: Maybe(Schema.String),
  diff: Maybe(Schema.String),
  verification: Schema.Array(Schema.Struct({
    argv: Schema.Array(Schema.String),
    exitCode: Schema.NullOr(Schema.Number),
    elapsedMs: Schema.Number,
  })),
  pr: Maybe(Schema.Struct({ number: Schema.Number, url: Schema.String })),
  publishedMs: Maybe(Schema.Number),
});
export type Fix = typeof Fix.Type;

/** An event in an item's history; what each kind carries is read in words by the page. */
export const HistoryEvent = Schema.Struct({
  subject: Maybe(Schema.String),
  atMs: Schema.Number,
  kind: Schema.String,
  data: Schema.Record(Schema.String, Schema.Unknown),
});
export type HistoryEvent = typeof HistoryEvent.Type;

/** A pull request as the host last described it. `unknown` until the host has answered. */
export const Pull = Schema.Struct({
  url: Schema.String,
  number: Schema.Number,
  title: Maybe(Schema.String),
  state: Schema.String,
  author: Maybe(Schema.String),
  mergedMs: Maybe(Schema.Number),
});
export type Pull = typeof Pull.Type;

/** A commit of a release. `why` says why it is a suspect for the problem being read; empty when it is not. */
export const ReleaseCommit = Schema.Struct({
  sha: Schema.String,
  subject: Schema.String,
  author: Maybe(Schema.String),
  committedAt: Schema.Number,
  files: Maybe(Schema.Number),
  paths: Schema.Array(Schema.String),
  flags: Maybe(Schema.Array(Schema.String)),
  pull: Maybe(Pull),
  why: Schema.Array(Schema.String),
});
export type ReleaseCommit = typeof ReleaseCommit.Type;

/** The release a problem was first seen after. */
export const Started = Schema.Struct({
  onsetMs: Schema.Number,
  afterMs: Maybe(Schema.Number),
  /** Whether that release is still the one running there. */
  current: Schema.Boolean,
  release: Schema.Struct({
    seq: Schema.Number,
    environment: Schema.String,
    revision: Schema.String,
    previous: Maybe(Schema.String),
    atMs: Maybe(Schema.Number),
    exact: Schema.Boolean,
    state: Schema.String,
    kind: Maybe(Schema.String),
    total: Schema.Number,
    reason: Maybe(Schema.String),
    commits: Schema.Array(ReleaseCommit),
    /** Whether Datadog's latency before and after it was compared, and the endpoints that got worse. */
    compared: Maybe(Schema.Struct({ state: Schema.String, reason: Maybe(Schema.String) })),
    worse: Maybe(Schema.Array(Schema.Struct({ resource: Schema.String, kind: Schema.String, incident: Schema.String, beforeP95: Maybe(Schema.Number), afterP95: Maybe(Schema.Number) }))),
  }),
});
export type Started = typeof Started.Type;

/** A pull request made for a problem, and how far it has got: merged, running in the environment, and whether the problem stopped. */
export const LinkedPull = Schema.Struct({
  ...Pull.fields,
  origin: Schema.String,
  shipped: Maybe(Schema.Struct({ revision: Schema.String, environment: Schema.String, atMs: Maybe(Schema.Number) })),
  outcome: Maybe(Schema.String),
});
export type LinkedPull = typeof LinkedPull.Type;

/** GET /v2/items/:id */
export const ItemDetail = Schema.Struct({
  incident: Incident,
  history: Schema.Array(HistoryEvent),
  findings: Schema.Array(Finding),
  investigations: Schema.Array(Schema.Struct({
    jobId: Schema.String,
    subject: Maybe(Schema.String),
    members: Maybe(Schema.Array(Schema.String)),
    originalTitle: Maybe(Schema.String),
    environment: Maybe(Schema.String),
    state: Schema.String,
    result: Schema.NullOr(InvestigationResult),
  })),
  turns: Schema.Array(Schema.Struct({
    text: Schema.String,
    state: Schema.String,
    answer: Maybe(Schema.String),
    reason: Maybe(Schema.String),
    reads: Maybe(Schema.Number),
  })),
  corrections: Schema.Array(Schema.Struct({ date: Schema.String, text: Schema.String })),
  fixable: Schema.Boolean,
  fixes: Schema.Array(Fix),
  started: Maybe(Started),
  pulls: Maybe(Schema.Array(LinkedPull)),
  /** Other problems near this one, each with why, and what the owner told the agents about it. */
  related: Maybe(Schema.Array(Schema.Struct({ id: Schema.String, why: Schema.String }))),
  notes: Maybe(Schema.Array(Note)),
  comparison: Maybe(Comparison),
  lens: Maybe(LensSpec),
  lenses: Maybe(Schema.Array(LensSpec)),
});
export type ItemDetail = typeof ItemDetail.Type;

/** GET /v2/focus: where a prompt on a subject goes, and a request key for one write. */
export const Focus = Schema.Struct({
  subject: Schema.String,
  label: Schema.String,
  promptTarget: Schema.Struct({ subject: Schema.String, mode: Schema.String }),
  requestKey: Schema.String,
});
export type Focus = typeof Focus.Type;

export const SearchHit = Schema.Struct({ id: Schema.String, title: Schema.String, excerpt: Schema.String });
export type SearchHit = typeof SearchHit.Type;

/** GET /v2/search: one page of matches and the cursor of the next. */
export const SearchPage = Schema.Struct({ items: Schema.Array(SearchHit), nextCursor: Schema.NullOr(Schema.String) });
export type SearchPage = typeof SearchPage.Type;

export const Audience = Schema.Literals(["owner", "team"]);
export type Audience = typeof Audience.Type;

/** GET /v2/brief */
export const Brief = Schema.Struct({ audience: Schema.String, text: Schema.String });
export type Brief = typeof Brief.Type;

/** POST /v2/ask */
export const Asked = Schema.Struct({ target: Schema.Struct({ subject: Schema.String, mode: Schema.String }) });
export type Asked = typeof Asked.Type;

/** POST /v2/open */
export const Opened = Schema.Struct({ url: Schema.String });

/** POST /v2/fixes/:id/publish */
export const Published = Schema.Struct({
  fix: Maybe(Schema.Struct({ pr: Maybe(Schema.Struct({ number: Schema.Number })), reason: Maybe(Schema.String) })),
});
export type Published = typeof Published.Type;

/** A request the service refused or could not answer: its HTTP status (0 when nothing answered) and its words. */
export class RequestFailed extends Schema.TaggedError<RequestFailed>()("RequestFailed", {
  status: Schema.Number,
  message: Schema.String,
}) {}

/** The page's own clocks, sampled together. */
export const Sample = Schema.Struct({ wallMs: Schema.Number, monoMs: Schema.Number });
export type Sample = typeof Sample.Type;

/** A way out, as the page sends it. */
export const WayOutBody = Schema.Struct({
  action: Schema.Literals(["done", "later", "never"]),
  when: Schema.optional(Schema.Literal("worse")),
  untilMs: Schema.optional(Schema.Number),
  reason: Schema.optional(Schema.String),
});
export type WayOutBody = typeof WayOutBody.Type;
