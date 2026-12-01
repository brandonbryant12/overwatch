/**
 * The stage: the page the address names. Home and one app (`Board.ts`); one environment or source; one problem told
 * for a person (what is wrong, how Overwatch knows, what is being done about it, what happened so far); and one
 * investigation of a problem, reading by reading, with the evidence each agent cited.
 */
import { Clipboard } from "@effect/platform-browser";
import { Effect, Predicate, Schema } from "effect";
import {
  type Finding,
  type Fix,
  type Incident,
  ItemDetail,
  LensSpec,
  type LinkedPull,
  type Piece,
  type ReleaseCommit,
  Snapshot,
} from "../domain/Overwatch.ts";
import { knownHandles, type LensMode, selectActiveLens, synthesizeEnvLens, synthesizeIncidentLens, validateLensHandles } from "../lens.ts";
import * as m from "../model.ts";
import { hrefOf } from "../route.ts";
import { afterText, comparedSentence, conclusion, headlineOf, type Moment, pullStanding, pullSteps, releaseSentence, sinceText, soonAfter, standing, story, told } from "../story.ts";
import { Command, defineView, el, emit, type H as Builder, run, type Step, TaggedEnum } from "../ui.ts";
import { causeTitle } from "./Banners.ts";
import { AppPage, Home, ProblemLine, problemsOf } from "./Board.ts";
import { AnnotatedSpark } from "./Glyphs.ts";
import { ahead, OutlookPanels } from "./Outlook.ts";
import { VisualLens } from "./VisualLens.ts";

const LensModeSchema = Schema.Literals(["auto", "ai", "derived"]);
const CaughtUpSchema = Schema.Struct({ seq: Schema.Number, atMs: Schema.Number });
const WhatsNewWindowSchema = Schema.Literals(["since", "24h"]);

export const Props = Schema.Struct({
  snapshot: Schema.NullOr(Snapshot),
  focus: Schema.NullOr(Schema.String),
  memberView: Schema.optional(Schema.Boolean),
  /** The app open on its own page when nothing is in focus. */
  app: Schema.NullOr(Schema.String),
  /** The investigation open on a problem's page. */
  investigation: Schema.NullOr(Schema.String),
  /** The focused item in full, when it has been read. */
  detail: Schema.NullOr(ItemDetail),
  connection: Schema.Literals(["unknown", "live", "stale", "down"]),
  serverNow: Schema.NullOr(Schema.Number),
  wallNow: Schema.Number,
  lensMode: LensModeSchema,
  lensLoading: Schema.Boolean,
  cachedAiLens: Schema.NullOr(LensSpec),
  caughtUp: Schema.NullOr(CaughtUpSchema),
  whatsNewWindow: WhatsNewWindowSchema,
  canUndoCaughtUp: Schema.Boolean,
  handoffCopied: Schema.Boolean,
});
export type Props = typeof Props.Type;

/** What the item's buttons ask for; the page decides what each means. */
export const ItemAction = Schema.Literals(["done", "later", "worse", "never", "undo", "investigate", "open", "copyHandoff", "handoffSheet", "correct", "fix", "raise", "lower", "review", "verifyMember"]);
export type ItemAction = typeof ItemAction.Type;

/** What the owner is writing to the agents about the problem on screen: kept while they type, cleared when it is sent. */
export const Model = Schema.Struct({ note: Schema.String });
export type Model = typeof Model.Type;
export const init: Model = { note: "" };

export const Message = TaggedEnum({
  ClickedBack: {},
  ClickedSubject: { subject: Schema.String },
  ClickedAction: { action: ItemAction },
  ClickedPublish: { fixId: Schema.String },
  ClickedHandle: { handle: Schema.String },
  ClickedJumpHandle: { handle: Schema.String },
  ClickedLensMode: { mode: LensModeSchema },
  ClickedGenerateLens: {},
  ClickedMarkCaughtUp: {},
  ClickedUndoCaughtUp: {},
  ClickedToggleWhatsNewWindow: {},
  SucceededCopyHandle: { handle: Schema.String },
  FailedCopyHandle: { reason: Schema.String },
  /** A starter question, put in the bar for the owner to send or change. */
  ClickedStarter: { text: Schema.String },
  UpdatedNote: { value: Schema.String },
  SubmittedNote: { investigate: Schema.Boolean },
  ClickedForget: { seq: Schema.Number },
  ClickedGroup: { title: Schema.String, incidents: Schema.Array(Schema.String) },
  ClickedDissolve: { id: Schema.String },
  ClickedDoneAll: { ids: Schema.Array(Schema.String) },
});
export type Message = typeof Message.Type;

export const Events = TaggedEnum({
  RequestedInbox: {},
  Picked: { subject: Schema.String },
  RequestedAction: { action: ItemAction },
  RequestedPublish: { fixId: Schema.String },
  RequestedJumpHandle: { handle: Schema.String },
  ChangedLensMode: { mode: LensModeSchema },
  RequestedGenerateLens: {},
  RequestedMarkCaughtUp: {},
  RequestedUndoCaughtUp: {},
  RequestedToggleWhatsNewWindow: {},
  Copied: { text: Schema.String },
  FailedCopy: { reason: Schema.String },
  RequestedDraft: { text: Schema.String },
  RequestedNote: { text: Schema.String, investigate: Schema.Boolean },
  RequestedForget: { seq: Schema.Number },
  RequestedGroup: { title: Schema.String, incidents: Schema.Array(Schema.String) },
  RequestedDissolve: { id: Schema.String },
  RequestedDoneAll: { ids: Schema.Array(Schema.String) },
});
export type Events = typeof Events.Type;

/** Copies an evidence handle; nothing is sent anywhere. */
export const CopyHandle = Command.define("CopyHandle", {
  args: { handle: Schema.String },
  messages: [Message.SucceededCopyHandle, Message.FailedCopyHandle],
  execute: ({ handle }) =>
    Effect.gen(function* () {
      const clipboard = yield* Clipboard.Clipboard;
      yield* clipboard.writeString(handle);
    }).pipe(
      Effect.match({
        onSuccess: () => Message.SucceededCopyHandle({ handle }),
        onFailure: (error) => Message.FailedCopyHandle({ reason: Predicate.isError(error.cause) ? error.cause.message : error.message }),
      }),
    ),
});

export const update = (model: Model, message: Message): Step<Model, Message, Events> =>
  Message.match(message, {
    ClickedBack: () => emit(model, Events.RequestedInbox()),
    ClickedSubject: ({ subject }) => emit(model, Events.Picked({ subject })),
    ClickedAction: ({ action }) => emit(model, Events.RequestedAction({ action })),
    ClickedPublish: ({ fixId }) => emit(model, Events.RequestedPublish({ fixId })),
    ClickedHandle: ({ handle }) => run(model, CopyHandle({ handle })),
    ClickedJumpHandle: ({ handle }) => emit(model, Events.RequestedJumpHandle({ handle })),
    ClickedLensMode: ({ mode }) => emit(model, Events.ChangedLensMode({ mode })),
    ClickedGenerateLens: () => emit(model, Events.RequestedGenerateLens()),
    ClickedMarkCaughtUp: () => emit(model, Events.RequestedMarkCaughtUp()),
    ClickedUndoCaughtUp: () => emit(model, Events.RequestedUndoCaughtUp()),
    ClickedToggleWhatsNewWindow: () => emit(model, Events.RequestedToggleWhatsNewWindow()),
    SucceededCopyHandle: ({ handle }) => emit(model, Events.Copied({ text: handle })),
    FailedCopyHandle: ({ reason }) => emit(model, Events.FailedCopy({ reason })),
    ClickedStarter: ({ text }) => emit(model, Events.RequestedDraft({ text })),
    UpdatedNote: ({ value }): Step<Model, Message, Events> => ({ model: { ...model, note: value } }),
    // The note leaves the field as it is sent; a blank one is not sent.
    SubmittedNote: ({ investigate }): Step<Model, Message, Events> => (model.note.trim() ? emit({ ...model, note: "" }, Events.RequestedNote({ text: model.note.trim(), investigate })) : { model }),
    ClickedForget: ({ seq }) => emit(model, Events.RequestedForget({ seq })),
    ClickedGroup: ({ title, incidents }) => emit(model, Events.RequestedGroup({ title, incidents })),
    ClickedDissolve: ({ id }) => emit(model, Events.RequestedDissolve({ id })),
    ClickedDoneAll: ({ ids }) => emit(model, Events.RequestedDoneAll({ ids })),
  });

type H = Builder<Message>;

const VERDICT: Record<string, string> = { real: "Real", not_real: "Not real", unsure: "Could not tell" };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const when = (ms: number) => new Date(ms).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });

// ---------------------------------------------------------------- small parts

const DB_TABLE_MAX_ROWS = 8;

const DbTableView = (h: H, columns: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>) =>
  el(
    h,
    "div",
    { class: "db-table-wrap" },
    el(
      h,
      "table",
      { class: "db-table" },
      el(h, "thead", {}, el(h, "tr", {}, ...columns.map((col) => el(h, "th", { attrs: { scope: "col" } }, col)))),
      el(h, "tbody", {}, ...rows.map((row) => el(h, "tr", {}, ...columns.map((_, idx) => el(h, "td", {}, row[idx] ?? ""))))),
    ),
  );

const HandleJump = (h: H, handle: string) =>
  el(
    h,
    "button",
    { class: "handle-jump", attrs: { type: "button", "data-handle-jump": handle, title: `Show evidence ${handle}` }, on: [h.OnClick(Message.ClickedJumpHandle({ handle }))] },
    "evidence",
  );

const TextWithHandles = (h: H, text: string) => m.splitHandleRefs(text).map((seg) => (seg.kind === "handle" ? HandleJump(h, seg.value) : seg.value));

/** Evidence as it was read: where it came from, then the lines themselves (a table for a database query). */
const Pieces = (h: H, pieces: ReadonlyArray<Piece>) =>
  pieces.map((p) => {
    const isDb = m.isDbPiece(p);
    const table = isDb ? m.parseDbEvidence(p.text) : null;
    const caption = el(
      h,
      "figcaption",
      {},
      el(h, "span", {}, isDb ? `Read-only query on ${p.source}` : p.source === "code" ? "From the code" : `From ${p.source}`),
      el(h, "button", { class: "handle", attrs: { type: "button", "data-handle-copy": p.handle, title: `Copy ${p.handle}` }, on: [h.OnClick(Message.ClickedHandle({ handle: p.handle }))] }, m.shortHandle(p.handle)),
    );
    if (isDb && table !== null) {
      const shown = table.rows.slice(0, DB_TABLE_MAX_ROWS), hidden = table.rows.slice(DB_TABLE_MAX_ROWS);
      return el(
        h,
        "figure",
        { class: ["evidence", "evidence-db"], attrs: { "data-handle": p.handle } },
        caption,
        table.query ? el(h, "code", { class: "db-query", attrs: { title: table.query } }, table.query) : null,
        DbTableView(h, table.columns, shown),
        hidden.length > 0 && el(h, "details", { class: "disclosure" }, el(h, "summary", {}, `${plural(hidden.length, "more row")}`), DbTableView(h, table.columns, hidden)),
      );
    }
    return el(h, "figure", { class: ["evidence", isDb && "evidence-db"], attrs: { "data-handle": p.handle } }, caption, el(h, "pre", {}, p.text));
  });

const SourceList = (h: H, sources: Snapshot["sources"], now: number) =>
  el(
    h,
    "ul",
    { class: "sources" },
    ...sources.map((x) =>
      el(
        h,
        "li",
        { class: x.failure ? "failing" : "", attrs: { "data-subject": x.subject }, on: [h.Key(x.subject)] },
        el(h, "a", { class: "subject-link", attrs: { href: hrefOf({ kind: "source", id: x.id }) } }, x.id),
        el(
          h,
          "span",
          {},
          x.failure ? `${causeTitle(x.failure)}${x.suspended ? "; retrying every five minutes" : ""}` : x.checkpointMs ? `read up to ${m.ago(x.checkpointMs, now)}` : "not read yet",
        ),
        x.fix ? el(h, "code", {}, x.fix) : null,
      )
    ),
  );

const Coverage = (h: H, snapshot: Snapshot, coverage: Snapshot["coverage"]) =>
  coverage.length === 0 ? null : el(
    h,
    "section",
    { class: "panel" },
    el(h, "h3", {}, "Recent reads"),
    coverage.length
      ? el(
        h,
        "ol",
        { class: "reads" },
        ...coverage.slice(0, 8).map((c) =>
          el(h, "li", { class: `cov-${c.state}` }, el(h, "span", {}, `${c.reading}: ${c.state === "complete" ? "read in full" : c.state}${c.missed ? ` (${c.missed} missed)` : ""}`), el(h, "time", {}, m.ago(c.toMs, snapshot.atMs)))
        ),
      )
      : el(h, "p", { class: "quiet-note" }, "Nothing read yet."),
  );

const Crumbs = (h: H, ...parts: ReadonlyArray<readonly [string, string | null]>) =>
  el(h, "nav", { class: "crumbs", attrs: { "aria-label": "Where you are" } }, el(h, "a", { attrs: { href: "#/" } }, "Home"), ...parts.map(([label, href]) => (href ? el(h, "a", { attrs: { href } }, label) : el(h, "span", {}, label))));

// ---------------------------------------------------------------- a problem

const Button = (h: H, off: boolean, action: ItemAction, label: string, title: string, primary = false) =>
  el(
    h,
    "button",
    { class: ["btn", primary && "primary"], attrs: { type: "button", "data-action": action, title }, on: [h.Disabled(off), h.OnClick(Message.ClickedAction({ action }))] },
    label,
  );

/** What the owner can do: put it away three ways, have it looked into or fixed, take it to OpenCode; the rest under More. */
/**
 * What to do, in one place under what is happening: the suggested next step beside the actions that carry it out,
 * then the ways to put it away. Everything else is under More or on the keyboard.
 */
const Decide = (h: H, i: Incident, d: ItemDetail | null, props: Props, next: string | null) => {
  const off = props.connection === "down";
  const done = d?.investigations.filter((x) => x.result).at(-1);
  const fixing = (d?.fixes ?? []).some((f) => ["queued", "proposing", "verifying", "verified", "published", "draft"].includes(f.state));
  const ready = d?.fixes.some((f) => f.action) ?? false;
  const running = d?.investigations.some((x) => !x.result && (x.state === "queued" || x.state === "running"));
  const canFix = done !== undefined && !done.members?.length && (done.subject ?? i.id) === i.id && d?.fixable === true && !fixing;
  const suggestion = ready ? "A verified fix is ready: review it under Fix and open its draft pull request."
    : next !== null ? next
    : running ? "Agents are looking into it; their conclusion appears below."
    : done === undefined ? "Have agents investigate it, or put it away if you already know why it happens."
    : done.result?.verdict === "not_real" ? "The agents found it is not a real problem; mark it done or mute it."
    : "Read how Overwatch knows below, then decide.";
  return el(
    h,
    "section",
    { class: ["block", "decide"], attrs: { role: "group", "aria-label": "What to do" } },
    el(h, "h2", { class: "block-title" }, "What to do"),
    el(h, "p", { class: "suggestion" }, el(h, "span", { class: "muted" }, next !== null && !ready ? "Suggested: " : ""), suggestion),
    el(
      h,
      "div",
      { class: "decide-group" },
      canFix && Button(h, off, "fix", "Prepare a fix", "Have an agent choose and verify a fix (f)", true),
      props.memberView && d?.fixable && !running && !fixing && Button(h, off, "verifyMember", "Verify this issue for a fix", "Investigate this issue against its own deployment and evidence"),
      i.way == null && (i.raised
        ? Button(h, off, "lower", "Lower", "Take back your raise; it goes where its own state puts it (e)")
        : i.group !== "needsYou" && Button(h, off, "raise", "Raise to Needs you", "Worth a look: keep it in Needs you until you put it away (e)")),
      !running && Button(h, off, "investigate", done ? "Investigate again" : "Investigate", "Have independent agents look into it (i)", done === undefined),
      Button(h, off, "open", "Open in OpenCode", "Continue in an OpenCode session with this problem loaded (o)"),
      el(
        h,
        "details",
        { class: "more" },
        el(h, "summary", { class: "btn" }, "More"),
        el(
          h,
          "div",
          { class: "more-menu" },
          el(
            h,
            "button",
            { class: ["menu-item", props.handoffCopied && "copied"], attrs: { type: "button", "data-action": "copyHandoff", "data-copied": props.handoffCopied ? "true" : undefined, title: "c" }, on: [h.Disabled(off), h.OnClick(Message.ClickedAction({ action: "copyHandoff" }))] },
            props.handoffCopied ? "Copied for OpenCode" : "Copy a prompt for OpenCode",
          ),
          el(h, "button", { class: "menu-item", attrs: { type: "button", "data-action": "handoffSheet", title: "Shift-O" }, on: [h.Disabled(off), h.OnClick(Message.ClickedAction({ action: "handoffSheet" }))] }, "Choose how to hand it to OpenCode…"),
          done !== undefined && el(h, "button", { class: "menu-item", attrs: { type: "button", "data-action": "correct", title: "y" }, on: [h.Disabled(off), h.OnClick(Message.ClickedAction({ action: "correct" }))] }, "Was this right? Correct Overwatch…"),
        ),
      ),
    ),
    el(
      h,
      "div",
      { class: ["decide-group", "put-away"] },
      el(h, "span", { class: "muted" }, i.way != null ? "It is put away." : "Or put it away:"),
      i.way != null
        ? Button(h, off, "undo", "Put back in the inbox", "Undo the last decision (u)")
        : Button(h, off, "done", "Done", "Dealt with; it comes back if it happens again (d)"),
      Button(h, off, "later", "Later…", "Put it off until something changes, or until a time (l)"),
      i.way == null && Button(h, off, "worse", "Until worse", "Put it off until it gets worse (w)"),
      Button(h, off, "never", "Mute…", "Hide it unless it gets much worse or more severe (n)"),
    ),
  );
};

/** How the latest investigation concluded, in words, and every investigation as a row that opens it. */
const HowWeKnow = (h: H, i: Incident, d: ItemDetail | null, now: number) => {
  const all = d?.investigations ?? [];
  const latest = [...all].reverse().find((x) => x.result);
  const running = all.find((x) => !x.result && (x.state === "queued" || x.state === "running"));
  const rows = [...all].map((x, n) => ({ x, n: n + 1 })).reverse();
  const at = (jobId: string) => d?.history.find((e) => e.kind === "adjudicated" && e.data.job === jobId)?.atMs ?? d?.history.find((e) => e.kind === "investigation_queued" && e.data.job === jobId)?.atMs;
  const header = () => {
    if (!latest?.result) return null;
    const r = latest.result, v = m.verdictView(r), c = conclusion(r);
    return el(
      h,
      "div",
      { class: ["verdict", `v-${c.tone}`], attrs: { "data-verdict": r.verdict, "data-tone": v.tone } },
      el(
        h,
        "header",
        {},
        el(h, "h3", {}, c.title),
        el(h, "p", { class: "tally" }, [v.label, v.votes, v.challenge, v.evidence].filter(Boolean).join(" · ")),
      ),
      el(h, "p", { class: "how" }, c.how),
    );
  };
  return el(
    h,
    "section",
    { class: "block" },
    el(h, "h2", { class: "block-title" }, "How Overwatch knows"),
    header(),
    running !== undefined &&
      el(h, "p", { class: "under-way" }, el(h, "span", { class: "orbit", attrs: { "aria-hidden": "true" } }), running.state === "queued" ? "An investigation is queued; it starts when an agent is free." : "Agents are reading the evidence now, each on its own."),
    !all.length && el(h, "p", { class: "quiet-note" }, "Nobody has looked into this yet. Investigate asks several agents to read the logs and the code independently; a challenger then tries to disprove what they find."),
    rows.length > 0 &&
      el(
        h,
        "ol",
        { class: "investigations" },
        ...rows.map(({ x, n }) => {
          const t = at(x.jobId);
          const outcome = x.result ? conclusion(x.result).title : x.state === "queued" ? "Queued" : x.state === "running" ? "Under way" : x.state === "parked" ? "Stopped" : "Finished without a result";
          const who = x.result ? `${plural(x.result.planned, "agent")}${x.result.challenge ? " and a challenger" : ""}` : "";
          return el(
            h,
            "li",
            { on: [h.Key(x.jobId)] },
            el(
              h,
              "a",
              { attrs: { href: hrefOf({ kind: "problem", id: i.id, investigation: x.jobId }), "data-investigation": x.jobId } },
              el(h, "span", { class: "inv-name" }, `Investigation ${n}`),
              el(h, "span", { class: ["inv-outcome", x.result ? `v-${conclusion(x.result).tone}` : "v-working"] }, outcome),
              el(h, "span", { class: "inv-meta" }, [who, t !== undefined ? m.ago(t, now) : ""].filter(Boolean).join(" · ")),
              el(h, "span", { class: "go", attrs: { "aria-hidden": "true" } }, "→"),
            ),
          );
        }),
      ),
  );
};

/** A unified diff, line by line. */
const Diff = (h: H, text: string) =>
  el(
    h,
    "pre",
    { class: "diff" },
    ...text.split("\n").slice(0, 60).map((l) =>
      l.startsWith("+") && !l.startsWith("+++") ? el(h, "ins", { class: "diff-line" }, l)
        : l.startsWith("-") && !l.startsWith("---") ? el(h, "del", { class: "diff-line" }, l)
        : el(h, "span", { class: ["diff-line", (l.startsWith("@@") || l.startsWith("diff --git")) && "diff-meta"] }, l)
    ),
  );

/** Where a fix has got to, as its four steps in words: what is done, what is under way, what is still to come. */
const Trail = (h: H, p: LinkedPull) =>
  el(h, "ol", { class: "trail" }, ...pullSteps(p).map((step) => el(h, "li", { class: step.state, on: [h.Key(step.label)] }, step.label)));

/** The pull requests made for the problem (prepared by Overwatch or linked from OpenCode), each with how far it has got. */
const Pulls = (h: H, pulls: ReadonlyArray<LinkedPull>, wallNow: number) =>
  el(
    h,
    "ul",
    { class: "pulls" },
    ...pulls.map((p) =>
      el(
        h,
        "li",
        { attrs: { "data-pull": p.url, "data-pull-state": p.outcome ?? (p.shipped ? "shipped" : p.state) }, on: [h.Key(p.url)] },
        el(h, "a", { attrs: { href: p.url, target: "_blank", rel: "noopener" } }, `#${p.number}`, p.title ? ` ${p.title}` : ""),
        el(
          h,
          "span",
          { class: "muted" },
          p.origin === "fix" ? "prepared by Overwatch" : "linked from OpenCode",
          p.author ? `, by ${p.author}` : "",
          p.mergedMs != null ? `, merged ${m.ago(p.mergedMs, wallNow)}` : "",
        ),
        el(h, "p", { class: ["pull-standing", p.outcome === "recurred" && "bad", p.outcome === "held" && "good"] }, `${pullStanding(p)}.`, p.outcome === "held" ? " You can mark the problem done." : ""),
        Trail(h, p),
      )
    ),
  );

/** Fixes: the pull requests made for it and how far each has got, then Overwatch's latest attempt in full, earlier ones in a line. */
const FixBlock = (h: H, d: ItemDetail | null, wallNow: number) => {
  const list: ReadonlyArray<Fix> = [...(d?.fixes ?? [])].reverse();
  const pulls = d?.pulls ?? [];
  if (!list.length && !pulls.length) return null;
  return el(
    h,
    "section",
    { class: ["block", "fixes"] },
    el(h, "h2", { class: "block-title" }, list.length ? "Fix" : "Pull requests"),
    pulls.length > 0 && Pulls(h, pulls, wallNow),
    ...list.map((f, n) =>
      el(
        h,
        "article",
        { class: ["fix", m.fixTone(f.state)], attrs: { "data-fix": f.id }, on: [h.Key(f.id)] },
        el(
          h,
          "header",
          {},
          el(h, "b", {}, m.FIX_LABEL[f.state] ?? f.state),
          f.pr ? el(h, "a", { attrs: { href: f.pr.url, target: "_blank", rel: "noopener" } }, `Draft pull request #${f.pr.number}`) : null,
          f.pr && f.publishedMs ? el(h, "span", { class: "muted" }, `opened ${m.ago(f.publishedMs, wallNow)}`) : null,
        ),
        f.reason ? el(h, "p", { class: "fix-reason" }, f.reason) : null,
        f.action
          ? el(
            h,
            "div",
            { class: "publish" },
            el(h, "button", { class: ["btn", "primary"], attrs: { type: "button", "data-publish": f.id, title: "Shift-P" }, on: [h.OnClick(Message.ClickedPublish({ fixId: f.id }))] }, f.action.label),
            el(h, "p", { class: "muted" }, `This ${f.action.effect}. Overwatch never merges and never force-pushes.`),
          )
          : el(h, "p", { class: ["next", "muted"] }, m.FIX_NEXT[f.state] ?? ""),
        f.host && f.state !== "published" ? el(h, "p", { class: "fix-reason" }, `On the host: ${f.host}`) : null,
        ...(n === 0 && f.diff
          ? [
            el(h, "p", { class: "muted" }, "The change, taken from Git: it undoes part of release ", el(h, "code", {}, String(f.deployed).slice(0, 7)), " and goes back toward ", el(h, "code", {}, String(f.previous).slice(0, 7)), "."),
            Diff(h, f.diff),
          ]
          : []),
        f.verification.length > 0 &&
          el(
            h,
            "ul",
            { class: "verification" },
            ...f.verification.map((v) =>
              el(h, "li", { class: v.exitCode === 0 ? "ok" : "failed" }, el(h, "code", {}, v.argv.join(" ")), el(h, "span", {}, `${v.exitCode === 0 ? "passed" : v.exitCode === null ? "did not finish" : `failed (exit ${v.exitCode})`} in ${(v.elapsedMs / 1000).toFixed(1)} s`))
            ),
          ),
      )
    ),
  );
};

/** One commit of a release: what it says, who wrote it, its pull request, and why the evidence points at it (if it does). */
const CommitLine = (h: H, c: ReleaseCommit) =>
  el(
    h,
    "li",
    { class: ["commit", c.why.length > 0 && "suspect"], attrs: { "data-commit": c.sha }, on: [h.Key(c.sha)] },
    el(h, "p", { class: "commit-subject" }, c.subject, c.pull != null && !c.subject.includes(`#${c.pull.number}`) ? ` (#${c.pull.number})` : ""),
    el(
      h,
      "p",
      { class: "muted" },
      el(h, "code", {}, c.sha.slice(0, 7)),
      c.author ? ` by ${c.author}` : "",
      c.paths.length ? ` · ${c.paths.slice(0, 3).join(", ")}${c.paths.length > 3 ? ` and ${c.paths.length - 3} more` : ""}` : "",
      c.pull != null && el(h, "span", {}, " · ", el(h, "a", { attrs: { href: c.pull.url, target: "_blank", rel: "noopener" } }, `pull request #${c.pull.number}`)),
    ),
    c.why.length > 0 && el(h, "p", { class: "commit-why" }, `It stands out because it ${c.why.join(", and ")}.`),
  );

/** What changed before the problem started: the release it was first seen after, the commits the evidence points at, then the rest. */
const ReleaseBlock = (h: H, i: Incident, d: ItemDetail | null) => {
  const s = d?.started;
  if (s == null) return null;
  const suspects = s.release.commits.filter((c) => c.why.length > 0), rest = s.release.commits.filter((c) => c.why.length === 0);
  const loaded = s.release.state === "loaded" && s.release.kind !== "rollback";
  return el(
    h,
    "section",
    { class: ["block", "release"], attrs: { "data-release": s.release.revision } },
    el(h, "h2", { class: "block-title" }, "What changed before it started"),
    el(h, "p", {}, releaseSentence(s, i.environment)),
    comparedSentence(s) !== null && el(h, "p", { class: "muted", attrs: { "data-compared": "" } }, comparedSentence(s) ?? ""),
    loaded && suspects.length > 0 && el(h, "h3", { class: "sub-title" }, suspects.length === 1 ? "The commit the evidence points at" : "The commits the evidence points at"),
    loaded && suspects.length > 0 && el(h, "ul", { class: "commits" }, ...suspects.map((c) => CommitLine(h, c))),
    loaded && suspects.length === 0 && s.release.commits.length > 0 && el(h, "p", { class: "muted" }, "Nothing in the evidence names a file or a word from any one of them, so none stands out."),
    rest.length > 0 &&
      (suspects.length > 0 || rest.length > 4
        ? el(h, "details", { class: "disclosure" }, el(h, "summary", {}, suspects.length > 0 ? `The other ${plural(rest.length, "commit")} in the release` : `Its ${plural(rest.length, "commit")}`), el(h, "ul", { class: "commits" }, ...rest.map((c) => CommitLine(h, c))))
        : el(h, "ul", { class: "commits" }, ...rest.map((c) => CommitLine(h, c)))),
  );
};

/** What happened, oldest first, in sentences. */
const Timeline = (h: H, moments: ReadonlyArray<Moment>, problemId: string, now: number) =>
  el(
    h,
    "section",
    { class: "block" },
    el(h, "h2", { class: "block-title" }, "What has happened"),
    el(
      h,
      "ol",
      { class: "history" },
      ...moments.map((x, n) =>
        el(
          h,
          "li",
          { class: ["moment", `by-${x.who}`, `tone-${x.tone}`], on: [h.Key(`${n}:${x.atMs}`)] },
          el(h, "time", { attrs: { title: new Date(x.atMs).toLocaleString() } }, m.ago(x.atMs, now)),
          el(h, "span", { class: "who" }, x.who === "you" ? "You" : x.who === "agents" ? "Agents" : x.who === "system" ? "GitHub" : "Overwatch"),
          x.investigation
            ? el(h, "a", { class: "moment-text", attrs: { href: hrefOf({ kind: "problem", id: problemId, investigation: x.investigation }) } }, x.text)
            : x.href
            ? el(h, "a", { class: "moment-text", attrs: { href: x.href, target: "_blank", rel: "noopener" } }, x.text)
            : el(h, "span", { class: "moment-text" }, x.text),
        )
      ),
    ),
  );

type Turn = ItemDetail["turns"][number];

/** A conversation with the agents, oldest first: each question, then its answer or where it stands. */
const Thread = (h: H, turns: ReadonlyArray<Turn>) =>
  el(
    h,
    "ul",
    { class: "turns" },
    ...turns.map((t, n) =>
      el(
        h,
        "li",
        { class: ["turn", t.state], on: [h.Key(String(n))] },
        el(h, "p", { class: "who" }, "You"),
        el(h, "p", { class: "question" }, t.text),
        el(h, "p", { class: "who" }, "Agent"),
        ...(t.state === "answered"
          ? [el(h, "div", { class: "answer" }, t.answer ?? ""), el(h, "p", { class: ["muted", "basis"] }, m.answerBasis(t))]
          : t.state === "failed"
          ? [el(h, "p", { class: "muted" }, `No answer: ${t.reason ?? ""}`)]
          : [el(h, "p", { class: "under-way" }, el(h, "span", { class: "orbit", attrs: { "aria-hidden": "true" } }), t.state === "running" ? "An agent is answering" : "Waiting for an agent")]),
      )
    ),
  );

/** Questions worth asking, as buttons that put them in the bar: the owner sends them as they are, or changes them first. */
const Starters = (h: H, questions: ReadonlyArray<string>) =>
  el(
    h,
    "div",
    { class: "starters" },
    ...questions.map((text) => el(h, "button", { class: "starter", attrs: { type: "button", "data-starter": "" }, on: [h.Key(text), h.OnClick(Message.ClickedStarter({ text }))] }, text)),
  );

const PROBLEM_STARTERS = (fixed: boolean, related: boolean): ReadonlyArray<string> => [
  "What are my options to fix this, and what does each one cost or risk?",
  "What would you check next, and what would it tell us?",
  fixed ? "Is the fix enough, or does it only hide the symptom?" : "What is the smallest safe change that would stop this?",
  related ? "Do the related problems share one root cause or a design issue?" : "Could this be a design issue rather than a one-off?",
  "Explain this to a teammate in three sentences.",
];

/**
 * Talking a problem through: the conversation so far, questions to start from, and what the owner wants the agents
 * to know. A note is read by every agent that looks at this problem afterwards (a question's answer, an
 * investigation), and can be forgotten.
 */
const Talk = (h: H, model: Model, d: ItemDetail | null, down: boolean) => {
  const turns = d?.turns ?? [], notes = (d?.notes ?? []).filter((n) => n.origin === "owner");
  return el(
    h,
    "section",
    { class: ["block", "talk"], attrs: { "data-talk": "" } },
    el(h, "h2", { class: "block-title" }, "Talk it through"),
    turns.length > 0
      ? Thread(h, turns)
      : el(h, "p", { class: "muted" }, "Ask in the bar at the bottom of the page. An agent reads the evidence, the code and the release before it answers, and can look further when it needs to."),
    Starters(h, PROBLEM_STARTERS((d?.pulls ?? []).length > 0 || (d?.fixes ?? []).length > 0, (d?.related ?? []).length > 0)),
    el(
      h,
      "form",
      { class: "note-form", attrs: { "data-note-form": "", autocomplete: "off" }, on: [h.OnSubmit(Message.SubmittedNote({ investigate: false }))] },
      el(h, "label", { class: "sub-title", attrs: { for: "note-text" } }, "Tell the agents something they cannot see"),
      el(h, "textarea", {
        class: "field",
        attrs: { id: "note-text", rows: "2", maxlength: "1000", placeholder: "For example: we switched payment providers on Friday; the pool was lowered on purpose for the load test.", "data-note": "" },
        on: [h.Value(model.note), h.OnInput((value) => Message.UpdatedNote({ value }))],
      }),
      el(
        h,
        "div",
        { class: "note-actions" },
        el(h, "button", { class: "btn", attrs: { type: "submit", disabled: model.note.trim() && !down ? undefined : "" } }, "Save note"),
        el(h, "button", { class: "btn", attrs: { type: "button", "data-note-investigate": "", disabled: model.note.trim() && !down ? undefined : "" }, on: [h.OnClick(Message.SubmittedNote({ investigate: true }))] }, "Save and investigate again"),
        el(h, "span", { class: "muted" }, "Every agent that looks at this problem afterwards reads it."),
      ),
    ),
    notes.length > 0 &&
      el(
        h,
        "ul",
        { class: "notes" },
        ...notes.map((n) =>
          el(
            h,
            "li",
            { attrs: { "data-note-seq": String(n.seq) }, on: [h.Key(String(n.seq))] },
            el(h, "p", {}, n.text),
            el(h, "p", { class: "muted" }, `You, ${new Date(n.atMs).toLocaleDateString([], { month: "short", day: "numeric" })} · `, el(h, "button", { class: "link", attrs: { type: "button" }, on: [h.OnClick(Message.ClickedForget({ seq: n.seq }))] }, "Forget")),
          )
        ),
      ),
  );
};

/** What agents kept for later about this problem (a lesson, a fix's outcome): read-only here, forgettable. */
const Kept = (h: H, d: ItemDetail | null) => {
  const kept = (d?.notes ?? []).filter((n) => n.origin !== "owner");
  if (!kept.length) return null;
  return el(
    h,
    "section",
    { class: "side-block" },
    el(h, "h3", {}, "Kept for next time"),
    el(
      h,
      "ul",
      { class: "notes" },
      ...kept.map((n) =>
        el(
          h,
          "li",
          { on: [h.Key(String(n.seq))] },
          el(h, "p", {}, n.text),
          el(h, "p", { class: "muted" }, `${m.NOTE_WHO[n.origin] ?? n.origin} · `, el(h, "button", { class: "link", attrs: { type: "button" }, on: [h.OnClick(Message.ClickedForget({ seq: n.seq }))] }, "Forget")),
        )
      ),
    ),
  );
};

/** The causes this problem is part of, as one line each at the top of its page. */
const CauseNotes = (h: H, i: Incident, snapshot: Snapshot) =>
  (snapshot.sharedCauses ?? []).filter((c) => c.members.includes(i.id)).map((c) =>
    el(
      h,
      "p",
      { class: ["status-note", "shared"], attrs: { "data-cause": c.id }, on: [h.Key(c.id)] },
      `One of ${plural(c.members.length, "problem")} that share a cause: `,
      el(h, "a", { attrs: { href: hrefOf({ kind: "cause", id: c.id }) } }, c.title),
    )
  );

/** Other problems near this one, each with why; and, when none of them is grouped with it yet, a way to group them. */
const RelatedBlock = (h: H, i: Incident, d: ItemDetail | null, snapshot: Snapshot, now: number) => {
  const near = (d?.related ?? []).flatMap((r) => { const other = snapshot.incidents.find((x) => x.id === r.id); return other ? [{ other, why: r.why }] : []; });
  if (!near.length) return null;
  const grouped = (snapshot.sharedCauses ?? []).some((c) => c.members.includes(i.id) && near.every((n) => c.members.includes(n.other.id)));
  return el(
    h,
    "section",
    { class: ["block", "related"], attrs: { "data-related": "" } },
    el(h, "h2", { class: "block-title" }, "Related problems"),
    el(
      h,
      "ul",
      { class: "related-list" },
      ...near.map(({ other, why }) =>
        el(
          h,
          "li",
          { class: [`sev-${other.severity}`, !other.active && "is-quiet"], on: [h.Key(other.id)] },
          el(h, "span", { class: "sev-dot", attrs: { "aria-hidden": "true" } }),
          el(h, "div", {}, el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id: other.id, investigation: null }), title: other.title } }, headlineOf(other)), el(h, "p", { class: "muted" }, `${other.environment} · ${other.active ? m.ago(other.lastMs, now) : "quiet"} · It ${why}.`)),
        )
      ),
    ),
    !grouped &&
      el(
        h,
        "p",
        { class: "related-group" },
        el(h, "button", { class: "btn", attrs: { type: "button", "data-group": "" }, on: [h.OnClick(Message.ClickedGroup({ title: headlineOf(i), incidents: [i.id, ...near.map((n) => n.other.id)] }))] }, near.length === 1 ? "Treat these two as one cause" : `Treat these ${near.length + 1} as one cause`),
        el(h, "span", { class: "muted" }, "They stay separate problems; the cause is a page that reads them together."),
      ),
  );
};

const CAUSE_STARTERS: ReadonlyArray<string> = [
  "Do these really share one root cause? What is the evidence for and against?",
  "Is this a design issue? What would a lasting fix look like, and what would it cost?",
  "What one change would address all of them, and what is the risk of making it?",
  "Which of these should be fixed first, and why?",
];

/**
 * A cause several problems share: what ties them, the problems themselves, what can be done to all of them at once,
 * and the conversation about it. The problems stay separate; this page reads them together.
 */
const CauseView = (h: H, focus: string, props: Props, snapshot: Snapshot) => {
  const now = props.serverNow ?? snapshot.atMs;
  const c = (snapshot.sharedCauses ?? []).find((x) => `cause:${x.id}` === focus);
  if (!c) return el(h, "div", { class: "page" }, Crumbs(h), el(h, "h2", { class: "headline" }, "This cause is not there any more."), el(h, "p", { class: "standfirst" }, "It was dissolved, or the problems it grouped are gone. The problems themselves are in the inbox."));
  const members = c.members.flatMap((id) => snapshot.incidents.filter((i) => i.id === id));
  const open = members.filter((i) => i.active && i.way == null);
  const releases = [...new Map(members.flatMap((i) => (i.since != null ? [[i.since.seq, i.since] as const] : []))).values()];
  const pulls = members.flatMap((i) => (i.pull != null ? [{ i, pull: i.pull }] : []));
  const turns = c.turns ?? [];
  const lead = snapshot.workGroups?.find((g) => g.causes.includes(c.id))?.lead ?? c.members[0];
  return el(
    h,
    "article",
    { class: ["problem", "cause", open.length ? "sev-error" : "sev-info"], attrs: { "data-cause-page": c.id } },
    Crumbs(h, [c.app, hrefOf({ kind: "app", app: c.app })]),
    el(
      h,
      "header",
      { class: "problem-head" },
      el(h, "p", { class: "eyebrow" }, `${m.CAUSE_KIND[c.kind] ?? "A shared cause"} in ${c.app}`),
      el(h, "h2", { class: "headline" }, c.title),
      el(h, "p", { class: "standfirst" }, `${plural(members.length, "problem")} · ${open.length ? `${open.length} still happening` : "none happening now"} · ${m.CAUSE_BY[c.origin] ?? ""}.`),
    ),
    el(
      h,
      "div",
      { class: "problem-grid" },
      el(
        h,
        "div",
        { class: "problem-main" },
        el(
          h,
          "section",
          { class: ["block", "summary"] },
          el(h, "h2", { class: "block-title" }, "What they share"),
          el(h, "p", { class: "lede" }, c.summary || "Nobody has written what ties these together yet. Ask an agent below, or open it in OpenCode."),
          releases.length > 0 && el(h, "p", { class: "muted" }, releases.length === 1 ? "They began after release " : "They began after releases ", ...releases.flatMap((r, n) => [n > 0 ? ", " : "", el(h, "code", {}, r.revision.slice(0, 7)), r.pull != null ? ` (#${r.pull})` : ""]), "."),
        ),
        el(
          h,
          "section",
          { class: ["block", "decide"] },
          el(h, "h2", { class: "block-title" }, "What to do"),
          el(h, "p", { class: "next" }, open.length ? "Work out the one change that addresses all of them. An agent in OpenCode can read every problem here and the code, and can open a pull request that Overwatch then follows on each." : "None of these is happening now. If a fix shipped, each problem's page says whether it held."),
          el(
            h,
            "div",
            { class: "actions" },
            lead && el(h, "a", { class: ["btn", "primary"], attrs: { href: hrefOf({ kind: "problem", id: lead, investigation: null }) } }, "Open lead issue"),
            el(h, "button", { class: "btn", attrs: { type: "button", "data-action": "open" }, on: [h.OnClick(Message.ClickedAction({ action: "open" }))] }, "Open in OpenCode"),
            open.length > 0 && el(h, "button", { class: "btn", attrs: { type: "button", "data-done-all": "" }, on: [h.OnClick(Message.ClickedDoneAll({ ids: open.map((i) => i.id) }))] }, `Mark all ${open.length} done`),
            el(h, "button", { class: "btn", attrs: { type: "button", "data-dissolve": "" }, on: [h.OnClick(Message.ClickedDissolve({ id: c.id }))] }, "These are not one cause"),
          ),
        ),
        el(
          h,
          "section",
          { class: "block" },
          el(h, "h2", { class: "block-title" }, "The problems"),
          el(h, "ul", { class: "problem-lines" }, ...members.map((i) => ProblemLine(h, i, now, true))),
          pulls.length > 0 && el(h, "ul", { class: "plain-list" }, ...pulls.map(({ i, pull }) => el(h, "li", { on: [h.Key(i.id)] }, `${headlineOf(i)}: ${pullStanding(pull)}.`))),
        ),
        el(
          h,
          "section",
          { class: ["block", "talk"], attrs: { "data-talk": "" } },
          el(h, "h2", { class: "block-title" }, "Talk it through"),
          turns.length > 0 ? Thread(h, turns) : el(h, "p", { class: "muted" }, "Ask in the bar at the bottom of the page. The agent reads the evidence of every problem here."),
          Starters(h, CAUSE_STARTERS),
        ),
      ),
      el(
        h,
        "aside",
        { class: "problem-side" },
        el(
          h,
          "section",
          { class: "side-block" },
          el(h, "h3", {}, "Facts"),
          el(
            h,
            "dl",
            { class: "facts" },
            el(h, "div", {}, el(h, "dt", {}, "App"), el(h, "dd", {}, el(h, "a", { attrs: { href: hrefOf({ kind: "app", app: c.app }) } }, c.app))),
            el(h, "div", {}, el(h, "dt", {}, "Where"), el(h, "dd", {}, [...new Set(members.map((i) => i.environment))].join(", "))),
            el(h, "div", {}, el(h, "dt", {}, "First seen"), el(h, "dd", {}, members.length ? m.ago(Math.min(...members.map((i) => i.firstMs)), now) : "")),
            el(h, "div", {}, el(h, "dt", {}, "Last seen"), el(h, "dd", {}, members.length ? m.ago(Math.max(...members.map((i) => i.lastMs)), now) : "")),
            el(h, "div", {}, el(h, "dt", {}, "Found by"), el(h, "dd", {}, c.origin === "overwatch" ? "Overwatch" : c.origin === "agent" ? "Agents" : c.origin === "session" ? "An OpenCode session" : "You")),
          ),
        ),
      ),
    ),
  );
};

/** Onset bucket of the 24-hour spark, after its deploy. */
const onsetBucketIndex = (spark: ReadonlyArray<number | null>): number | null => {
  const first = spark.findIndex((v) => typeof v === "number" && v > 0);
  return first >= 0 ? first : null;
};

const GroupWorkspace = (h: H, model: Model, i: Incident, d: ItemDetail | null, props: Props, snapshot: Snapshot,
  group: NonNullable<Snapshot["workGroups"]>[number]) => {
  const members = group.members.flatMap((id) => snapshot.incidents.filter((m) => m.id === id));
  const causes = (snapshot.sharedCauses ?? []).filter((c) => group.causes.includes(c.id));
  const jobs = d?.investigations ?? [];
  const working = jobs.some((j) => (j.state === "queued" || j.state === "running") &&
    j.members?.length === members.length && group.members.every((id) => j.members?.includes(id)));
  const off = props.connection === "down";
  return el(h, "article", { class: "problem", attrs: { "data-group-workspace": i.id } },
    Crumbs(h, [i.app, hrefOf({ kind: "app", app: i.app })]),
    el(h, "header", { class: "problem-head" },
      el(h, "p", { class: "eyebrow" }, `${i.app} · ${members.length} grouped issues`),
      el(h, "h2", { class: "headline" }, causes[0]?.title ?? i.title),
      el(h, "p", { class: "standfirst" }, `Lead issue: ${i.title} · ${members.filter((m) => m.active && !m.way).length} active and open`)),
    el(h, "section", { class: "block" },
      ...causes.map((c) => el(h, "p", {}, c.summary, " ", el(h, "a", { attrs: { href: hrefOf({ kind: "cause", id: c.id }) } }, "Manage grouping"))),
      working ? el(h, "p", { class: "under-way" }, "Group investigation in progress") : Button(h, off, "investigate", "Investigate group", "Investigate the evidence across these issues", true),
      Button(h, off, "open", "Open in OpenCode", "Open a session with the group context")),
    el(h, "section", { class: "block", attrs: { "data-group-members": "" } },
      el(h, "h2", { class: "block-title" }, "Issues in this group"),
      el(h, "ul", { class: "plain-list" }, ...members.map((m) => el(h, "li", {},
        el(h, "a", { attrs: { href: hrefOf({ kind: "member", id: m.id }) } }, m.title),
        ` · ${m.environment} · ${m.way?.kind ?? (m.active ? "active" : "quiet")}${m.id === i.id ? " · lead" : ""}`)))),
    el(h, "section", { class: "block" }, el(h, "h2", { class: "block-title" }, "Investigations"),
      jobs.length ? el(h, "ul", { class: "plain-list" }, ...[...jobs].reverse().map((j) =>
        el(h, "li", {}, el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id: j.subject ?? i.id, investigation: j.jobId }) } },
          j.members?.length ? `Group investigation · ${j.members.length} issues` : j.originalTitle ?? snapshot.incidents.find((m) => m.id === j.subject)?.title ?? i.title),
          ` · ${j.result ? VERDICT[j.result.verdict] : j.state}`))) : el(h, "p", { class: "muted" }, "No investigations yet.")),
    Talk(h, model, d, off));
};

const ProblemView = (h: H, model: Model, i: Incident, d: ItemDetail | null, props: Props, snapshot: Snapshot) => {
  const now = props.serverNow ?? snapshot.atMs;
  const t = told(i, d);
  const workspace = snapshot.workGroups?.find((g) => g.members.includes(i.id));
  // The release it was first seen after is the service's: the latest rollout at or before its first provider time.
  const since = sinceText(i.since), began = i.since != null && soonAfter(i.since.afterMs);
  const sources = snapshot.sources.filter((x) => x.app === i.app && x.environment === i.environment);
  const left = ahead(snapshot, i, now).left;
  const way = i.way;
  const severity = i.severity === "error" ? "Error" : i.severity === "warn" ? "Warning" : "Problem";
  const derivedLens = synthesizeIncidentLens(snapshot, i, d, now);
  const { lens, hasAi, validation } = selectActiveLens(d, props.lensMode, props.cachedAiLens, derivedLens);
  const wayText = way == null ? null
    : way.kind === "done" ? "You marked this done. It comes back if it happens again."
    : way.kind === "never" ? "You muted this. Only a much worse or more severe return brings it back."
    : `You put this off ${way.when ? "until it gets worse" : way.untilMs ? `until ${when(way.untilMs)}` : "until something changes"}.`;
  return el(
    h,
    "article",
    { class: ["problem", `sev-${i.severity}`] },
    Crumbs(h, [i.app, hrefOf({ kind: "app", app: i.app })], [i.environment, hrefOf({ kind: "env", app: i.app, env: i.environment })]),
    el(
      h,
      "header",
      { class: "problem-head" },
      el(h, "p", { class: "eyebrow" }, el(h, "span", { class: "sev-dot", attrs: { "aria-hidden": "true" } }), `${severity} in ${i.app} ${i.environment}`, !i.active && " · gone quiet"),
      el(h, "h2", { class: "headline" }, t.headline),
      el(h, "p", { class: "standfirst" }, standing(i, now), since ? ` · ${began ? "began" : "first seen"} ${since}` : ""),
      t.written && el(h, "p", { class: "logged" }, el(h, "span", {}, "Logged as"), el(h, "code", {}, i.title)),
    ),
    wayText !== null && el(h, "p", { class: "status-note" }, wayText, way?.reason ? ` Your note: “${way.reason}”.` : ""),
    i.returned != null && way == null && el(h, "p", { class: ["status-note", "back"] }, `It came back: ${i.returned.reason}`),
    workspace && el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id: workspace.lead, investigation: null }) } }, "Back to the group’s lead issue"),
    ...CauseNotes(h, i, snapshot),
    i.raised === true && way == null && el(h, "p", { class: ["status-note", "back"] }, i.raisedWhy ? `Overwatch raised this: ${i.raisedWhy}` : "You raised this: it stays in Needs you until you put it away or lower it."),
    el(
      h,
      "div",
      { class: "problem-grid" },
      el(
        h,
        "div",
        { class: "problem-main" },
        el(
          h,
          "section",
          { class: ["block", "summary"] },
          el(h, "h2", { class: "block-title" }, "What is happening"),
          el(
            h,
            "p",
            { class: "lede" },
            t.summary ?? (d?.investigations.length
              ? "The agents did not write a summary. Their findings are under How Overwatch knows."
              : `${i.app} ${i.environment} logged this ${i.exact ? plural(i.count, "time") : `at least ${plural(i.count, "time")}`}. Nobody has looked into why yet.`),
          ),
          t.impact !== null && el(h, "dl", { class: "facts-inline" }, el(h, "div", {}, el(h, "dt", {}, "Who it affects"), el(h, "dd", {}, t.impact))),
          d?.comparison != null && el(h, "section", { class: "panel" }, el(h, "h3", {}, "Staging against production"), el(h, "p", {}, m.comparisonText(d.comparison) ?? "")),
        ),
        Decide(h, i, d, props, t.next),
        ReleaseBlock(h, i, d),
        HowWeKnow(h, i, d, now),
        FixBlock(h, d, props.wallNow),
        RelatedBlock(h, i, d, snapshot, now),
        Talk(h, model, d, props.connection === "down"),
        Timeline(h, story(i, d, snapshot), i.id, now),
        el(
          h,
          "details",
          { class: ["block", "picture", "disclosure"] },
          el(h, "summary", {}, "The evidence as a picture"),
          VisualLens(
            h,
            { lens, validation, validHandles: knownHandles(d), hasAi, mode: props.lensMode, loading: props.lensLoading, canGenerate: props.connection !== "down", heading: "The evidence, drawn" },
            {
              onCopyHandle: (handle) => Message.ClickedHandle({ handle }),
              onJumpHandle: (handle) => Message.ClickedJumpHandle({ handle }),
              onSwitchMode: (mode: LensMode) => Message.ClickedLensMode({ mode }),
              onGenerateAi: () => Message.ClickedGenerateLens(),
            },
          ),
        ),
      ),
      el(
        h,
        "aside",
        { class: "problem-side" },
        el(
          h,
          "section",
          { class: "side-block" },
          el(h, "h3", {}, "Facts"),
          el(
            h,
            "dl",
            { class: "facts" },
            el(h, "div", {}, el(h, "dt", {}, "Where"), el(h, "dd", {}, el(h, "a", { attrs: { href: hrefOf({ kind: "env", app: i.app, env: i.environment }) } }, `${i.app} ${i.environment}`))),
            el(h, "div", {}, el(h, "dt", {}, "How often"), el(h, "dd", { class: !i.exact ? "bound" : "" }, i.exact ? `${i.count.toLocaleString("en-US")} times, counted exactly` : `at least ${i.count.toLocaleString("en-US")} times; part of the time could not be read`)),
            el(h, "div", {}, el(h, "dt", {}, "First seen"), el(h, "dd", { attrs: { title: new Date(i.firstMs).toLocaleString() } }, m.ago(i.firstMs, now))),
            el(h, "div", {}, el(h, "dt", {}, "Last seen"), el(h, "dd", { attrs: { title: new Date(i.lastMs).toLocaleString() } }, m.ago(i.lastMs, now))),
            i.since != null && el(h, "div", {}, el(h, "dt", {}, began ? "Began" : "First seen"), el(h, "dd", {}, `${afterText(i.since.afterMs)} release `, el(h, "code", {}, i.since.revision.slice(0, 7)))),
            el(h, "div", {}, el(h, "dt", {}, "Status"), el(h, "dd", {}, i.active ? "Happening now" : "Quiet")),
          ),
        ),
        el(
          h,
          "section",
          { class: "side-block" },
          el(h, "h3", {}, "Last 24 hours"),
          AnnotatedSpark(h, i.spark, { deploySha: began ? i.since!.revision : null, onsetIndex: began ? onsetBucketIndex(i.spark) : null }),
          el(h, "div", { class: "axis" }, el(h, "span", {}, "24h ago"), el(h, "span", {}, "now")),
          left !== null && el(h, "p", { class: "muted" }, left.long),
        ),
        el(h, "section", { class: "side-block" }, el(h, "h3", {}, "Read from"), SourceList(h, sources, now)),
        Kept(h, d),
        d !== null && d.corrections.length > 0 &&
          el(
            h,
            "section",
            { class: "side-block" },
            el(h, "h3", {}, `Your corrections for ${i.app}`),
            el(h, "ul", { class: "corrections" }, ...d.corrections.map((c) => el(h, "li", {}, el(h, "time", {}, c.date), " ", c.text))),
          ),
      ),
    ),
  );
};

// ---------------------------------------------------------------- one investigation

const Reading = (h: H, slot: string | number, verdict: string | null | undefined, f: Finding | undefined, reason: string | null | undefined) => {
  const claims = f?.claims ?? [];
  const list = (title: string, items: ReadonlyArray<string> | null | undefined) =>
    items && items.length ? el(h, "div", { class: "aside-list" }, el(h, "h4", {}, title), el(h, "ul", {}, ...items.map((x) => el(h, "li", {}, x)))) : null;
  return el(
    h,
    "article",
    { class: ["reading", `v-${verdict ?? "missing"}`], on: [h.Key(String(slot))] },
    el(h, "header", {}, el(h, "span", { class: "agent" }, `Agent ${slot}`), el(h, "b", { class: "reading-verdict" }, verdict ? VERDICT[verdict] ?? verdict : "Did not finish")),
    el(h, "p", { class: "reading-cause" }, ...TextWithHandles(h, f?.body?.cause ?? reason ?? "No finding was filed.")),
    ...claims.flatMap((c) => [el(h, "p", { class: "claim" }, ...TextWithHandles(h, c.statement)), ...Pieces(h, c.pieces ?? [])]),
    list("Ruled out", f?.body?.ruled_out),
    list("Not checked", f?.body?.not_checked),
  );
};

/** The investigation in three lines: why most agreed, why the others did not, what the challenger found. */
const InShort = (h: H, r: NonNullable<ItemDetail["investigations"][number]["result"]>, d: ItemDetail, challenge: { readonly outcome?: string | null | undefined; readonly reason?: string | null | undefined } | null) => {
  const cause = (x: (typeof r.readings)[number]) => d.findings.find((f) => f.id === x.findingId)?.body?.cause ?? x.reason ?? null;
  const said = (xs: ReadonlyArray<(typeof r.readings)[number]>) => [...new Set(xs.map(cause).filter((c): c is string => Boolean(c)))];
  const agree = r.readings.filter((x) => x.verdict === r.verdict), others = r.readings.filter((x) => x.verdict !== r.verdict);
  const word = (v: string | null | undefined) => (v ? VERDICT[v]?.toLowerCase() ?? v : "did not finish");
  const lines: Array<readonly [string, string]> = [];
  if (agree.length && said(agree).length) lines.push([`Why ${agree.length === r.planned ? "all" : agree.length} found it ${word(r.verdict)}`, said(agree).join(" · ")]);
  for (const x of others) lines.push([`Agent ${x.slot}: ${word(x.verdict)}`, cause(x) ?? "No finding was filed."]);
  if (challenge) lines.push(["The challenger", `${challenge.outcome === "upheld" ? "Could not disprove it" : challenge.outcome === "disproved" ? "Disproved it" : challenge.outcome === "unsure" ? "Could not decide" : "Did not report"}${challenge.reason ? `: ${challenge.reason}` : "."}`]);
  return lines.length === 0 ? null : el(
    h,
    "section",
    { class: ["block", "in-short"] },
    el(h, "h2", { class: "block-title" }, "In short"),
    el(h, "dl", { class: "short-list" }, ...lines.map(([k, v]) => el(h, "div", {}, el(h, "dt", {}, k), el(h, "dd", {}, ...TextWithHandles(h, v))))),
  );
};

const InvestigationView = (h: H, i: Incident, d: ItemDetail, jobId: string, props: Props, snapshot: Snapshot) => {
  const now = props.serverNow ?? snapshot.atMs;
  const n = d.investigations.findIndex((x) => x.jobId === jobId);
  const inv = d.investigations[n];
  const original = snapshot.incidents.find((member) => member.id === inv?.subject) ?? i;
  const headline = inv?.originalTitle ?? original.title;
  const environment = inv?.environment ?? original.environment;
  const lead = snapshot.workGroups?.find((g) => g.members.includes(i.id))?.lead ?? i.id;
  const back = hrefOf({ kind: "problem", id: lead, investigation: null });
  const crumbs = Crumbs(h, [i.app, hrefOf({ kind: "app", app: i.app })], [environment, hrefOf({ kind: "env", app: i.app, env: environment })], [headline, back], [`Investigation ${n + 1}`, null]);
  if (inv === undefined) return el(h, "article", { class: "investigation" }, crumbs, el(h, "h2", { class: "headline" }, "This investigation is not recorded for this problem."), el(h, "a", { attrs: { href: back } }, "← Back to the problem"));
  const started = d.history.find((e) => e.kind === "investigation_queued" && e.data.job === jobId);
  const finished = d.history.find((e) => e.kind === "adjudicated" && e.data.job === jobId);
  const r = inv.result;
  const c = r ? conclusion(r) : null;
  const challenge = r?.challenge ?? null;
  return el(
    h,
    "article",
    { class: "investigation" },
    crumbs,
    el(
      h,
      "header",
      { class: "problem-head" },
      el(h, "p", { class: "eyebrow" }, `Investigation ${n + 1} of ${d.investigations.length}`, started ? ` · ${started.data.origin === "automatic" ? "started by Overwatch" : "requested"} ${m.ago(started.atMs, now)}` : "", finished ? ` · finished ${m.ago(finished.atMs, now)}` : ""),
      el(h, "h2", { class: "headline" }, c ? c.title : inv.state === "queued" ? "Waiting for a free agent" : inv.state === "running" ? "Agents are reading the evidence" : "Ended without a result"),
      el(h, "p", { class: "standfirst" }, c ? c.how : "Each agent works on its own copy of the evidence and does not see the others."),
      el(h, "p", { class: "logged" }, el(h, "span", {}, "About"), el(h, "a", { attrs: { href: back } }, headline)),
    ),
    inv.members && el(h, "section", { class: "block" },
      el(h, "h2", { class: "block-title" }, "Issues included when this investigation started"),
      el(h, "ul", { class: "plain-list" }, ...inv.members.map((id) => {
        const member = snapshot.incidents.find((x) => x.id === id);
        return el(h, "li", {}, member ? `${member.environment} · ${member.title}` : id);
      }))),
    r !== null && (snapshot.pendingReviews?.some((j) => j.jobId === jobId)
      ? Button(h, props.connection === "down", "review", "Mark reviewed", "Remove this result from the review list", true)
      : snapshot.pendingReviews != null && el(h, "p", { class: "muted" }, "Reviewed")),
    r !== null && InShort(h, r, d, challenge),
    r !== null &&
      el(
        h,
        "section",
        { class: "block" },
        el(h, "h2", { class: "block-title" }, "What each agent found"),
        el(h, "p", { class: "muted" }, "Every agent read your logs, metrics and the code at the deployed commit, starting from a different place. Each could cite only evidence it had actually read."),
        el(
          h,
          "div",
          { class: "readings" },
          ...r.readings.map((x) => Reading(h, x.slot, x.verdict, d.findings.find((f) => f.id === x.findingId), x.reason)),
        ),
      ),
    challenge !== null &&
      el(
        h,
        "section",
        { class: "block" },
        el(h, "h2", { class: "block-title" }, "The challenge"),
        el(
          h,
          "article",
          { class: ["reading", "challenger", `c-${challenge.outcome ?? "missing"}`] },
          el(
            h,
            "header",
            {},
            el(h, "span", { class: "agent" }, "Challenger"),
            el(h, "b", { class: "reading-verdict" }, challenge.outcome === "upheld" ? "Could not disprove it" : challenge.outcome === "disproved" ? "Disproved it" : challenge.outcome === "unsure" ? "Could not decide" : "Did not report"),
          ),
          el(h, "p", { class: "muted" }, "A separate agent is shown only the majority's claims and asked to prove them wrong."),
          el(h, "p", { class: "reading-cause" }, ...TextWithHandles(h, challenge.reason ?? "")),
          ...Pieces(h, challenge.pieces ?? []),
        ),
      ),
    el(
      h,
      "section",
      { class: ["block", "rule"] },
      el(h, "h2", { class: "block-title" }, "How the verdict is decided"),
      el(h, "p", { class: "muted" }, "Code, not a model, decides. A problem counts as real only when most planned agents say real and the challenger fails to disprove it. It counts as seen only when an agreeing agent cited a line read from your logs or metrics. Anything else stays with you, with the disagreement shown."),
    ),
  );
};

// ---------------------------------------------------------------- an environment, a source

/** Readings left out of an environment's health ("disk:logs"), in words: which source, which kind of reading. */
const notMeasured = (excluded: ReadonlyArray<string>) => {
  const bySource = new Map<string, Array<string>>();
  for (const x of excluded) {
    const at = x.lastIndexOf(":"), source = at > 0 ? x.slice(0, at) : x, reading = at > 0 ? x.slice(at + 1) : "readings";
    bySource.set(source, [...(bySource.get(source) ?? []), reading]);
  }
  const parts = [...bySource].map(([source, readings]) => `${readings.join(" and ")} from the ${source} source`);
  return `Not part of this environment's health: ${parts.join("; ")}. Overwatch does not expect those readings here, so a problem that shows only there will not change the health above.`;
};

const EnvironmentView = (h: H, subject: string, props: Props, snapshot: Snapshot) => {
  const e = snapshot.environments.find((x) => x.subject === subject);
  if (!e) return el(h, "div", { class: "page" }, el(h, "h2", { class: "headline" }, "This environment is not watched."));
  const now = props.serverNow ?? snapshot.atMs;
  const health = m.cellHealth(e, props.connection, props.serverNow);
  const sources = snapshot.sources.filter((x) => x.app === e.app && x.environment === e.environment);
  const coverage = snapshot.coverage.filter((c) => sources.some((x) => x.id === c.source)).slice(-12).reverse();
  const metrics = snapshot.metrics.filter((x) => sources.some((y) => y.id === x.source));
  const open = problemsOf(snapshot, e.app, e.environment);
  const away = snapshot.incidents.filter((i) => i.app === e.app && i.environment === e.environment && i.way != null);
  const errors = open.filter((i) => i.active && i.severity === "error").length;
  const deploy = [...snapshot.deploys].reverse().find((d) => d.app === e.app && d.environment === e.environment);
  const envLens = synthesizeEnvLens(snapshot, e, now);
  const policy = m.policyTags(e);
  return el(
    h,
    "article",
    { class: ["env-page", `h-${health}`] },
    Crumbs(h, [e.app, hrefOf({ kind: "app", app: e.app })], [e.environment, null]),
    el(
      h,
      "header",
      { class: "problem-head" },
      el(h, "p", { class: "eyebrow" }, el(h, "span", { class: "dot", attrs: { "aria-hidden": "true" } }), `${e.app} · ${m.HEALTH_LABEL[health] ?? ""}`),
      el(h, "h2", { class: "headline" }, e.environment),
      el(h, "p", { class: "standfirst" }, m.healthLine(health, errors, open.filter((i) => i.active).length - errors), deploy ? ". Running " : "", deploy ? el(h, "code", {}, deploy.revision.slice(0, 7)) : null, deploy?.previous ? `, released over ${deploy.previous.slice(0, 7)}` : "", "."),
      e.excluded.length > 0 && el(h, "p", { class: "muted" }, notMeasured(e.excluded)),
    ),
    el(
      h,
      "div",
      { class: "problem-grid" },
      el(
        h,
        "div",
        { class: "problem-main" },
        el(
          h,
          "section",
          { class: "block" },
          el(h, "h2", { class: "block-title" }, "Open problems"),
          open.length ? el(h, "ul", { class: "problem-lines" }, ...open.map((i) => ProblemLine(h, i, now)))
            : el(h, "p", { class: "quiet-note" }, health === "quiet" || health === "attention" ? "None open." : "None recorded, but Overwatch cannot read everything here, so this may not be the whole picture."),
          away.length > 0 &&
            el(h, "details", { class: "disclosure" }, el(h, "summary", {}, `${plural(away.length, "problem")} you put away`), el(h, "ul", { class: "problem-lines" }, ...away.map((i) => ProblemLine(h, i, now)))),
        ),
        ...OutlookPanels(h, snapshot, e, now),
        envLens &&
          el(
            h,
            "section",
            { class: ["block", "picture"] },
            VisualLens(
              h,
              { lens: envLens, validation: validateLensHandles(envLens, new Set()), validHandles: new Set(), hasAi: false, mode: "derived", loading: false, canGenerate: false, heading: "Recent activity" },
              { onCopyHandle: (handle) => Message.ClickedHandle({ handle }) },
            ),
          ),
      ),
      el(
        h,
        "aside",
        { class: "problem-side" },
        el(h, "section", { class: "side-block" }, el(h, "h3", {}, "Read from"), SourceList(h, sources, snapshot.atMs)),
        metrics.length > 0 &&
          el(
            h,
            "section",
            { class: "side-block" },
            el(h, "h3", {}, "Gauges"),
            el(h, "ul", { class: "gauges" }, ...metrics.map((x) => el(h, "li", { class: x.breach ? "breach" : "" }, el(h, "span", {}, x.name), el(h, "b", {}, String(x.value)), x.breach && el(h, "em", {}, "over its limit")))),
          ),
        policy.length > 0 && el(h, "section", { class: "side-block" }, el(h, "h3", {}, "How Overwatch treats it"), el(h, "ul", { class: "plain-list" }, ...policy.map((t) => el(h, "li", {}, t.title)))),
        Coverage(h, snapshot, coverage),
      ),
    ),
  );
};

const SourceView = (h: H, subject: string, props: Props, snapshot: Snapshot) => {
  const x = snapshot.sources.find((y) => y.subject === subject);
  if (!x) return el(h, "div", { class: "page" }, el(h, "h2", { class: "headline" }, "This source is not configured."));
  const e = snapshot.environments.find((y) => y.app === x.app && y.environment === x.environment);
  const coverage = snapshot.coverage.filter((c) => c.source === x.id).slice(-12).reverse();
  const readings = (e?.readings ?? []).filter((r) => r.source === x.id);
  const now = props.serverNow ?? snapshot.atMs;
  return el(
    h,
    "article",
    { class: "env-page" },
    Crumbs(h, [x.app, hrefOf({ kind: "app", app: x.app })], [x.environment, hrefOf({ kind: "env", app: x.app, env: x.environment })], [x.id, null]),
    el(
      h,
      "header",
      { class: "problem-head" },
      el(h, "p", { class: "eyebrow" }, `${x.kind} source`),
      el(h, "h2", { class: "headline" }, x.id),
      el(h, "p", { class: "standfirst" }, x.failure ? `${causeTitle(x.failure)}${x.suspended ? "; Overwatch retries every five minutes" : ""}.` : x.checkpointMs ? `Read up to ${m.ago(x.checkpointMs, snapshot.atMs)}.` : "Not read yet."),
    ),
    x.fix ? el(h, "p", { class: "status-note" }, "To repair it: ", el(h, "code", {}, x.fix)) : null,
    el(
      h,
      "section",
      { class: "panel" },
      el(h, "h3", {}, x.failure ? "Last successful readings" : "Readings"),
      x.failure && el(h, "p", { class: "muted" }, "From before it stopped being readable; nothing newer has been measured."),
      el(
        h,
        "ul",
        { class: "gauges" },
        ...readings.map((r) =>
          el(h, "li", { class: r.state === "ok" ? "" : "breach" }, el(h, "span", {}, r.reading), el(h, "b", {}, r.state ?? "never read"), el(h, "span", { class: "muted" }, r.okMs === null ? "never measured" : `measured ${m.ago(r.okMs, now)}`))
        ),
      ),
    ),
    Coverage(h, snapshot, coverage),
  );
};

// ---------------------------------------------------------------- the stage

export const view = defineView<Model, Message, Props>((model, props, h) => {
  const { snapshot, focus } = props;
  const stage = { class: "stage", attrs: { "data-stage": "", "aria-live": "polite", "data-focus-id": focus ?? undefined } };
  if (focus === null) {
    if (snapshot === null) return el(h, "section", stage, el(h, "div", { class: "page" }, el(h, "p", { class: "quiet-note" }, "Waiting for the first reading…")));
    const board = {
      snapshot,
      connection: props.connection,
      serverNow: props.serverNow,
      caughtUp: props.caughtUp,
      whatsNewWindow: props.whatsNewWindow,
      canUndoCaughtUp: props.canUndoCaughtUp,
    };
    return el(
      h,
      "section",
      stage,
      props.app !== null
        ? AppPage(h, props.app, board, (seq) => Message.ClickedForget({ seq }))
        : Home(h, board, {
          onMarkCaughtUp: () => Message.ClickedMarkCaughtUp(),
          onUndoCaughtUp: () => Message.ClickedUndoCaughtUp(),
          onToggleWindow: () => Message.ClickedToggleWhatsNewWindow(),
        }),
    );
  }
  if (snapshot !== null && focus.startsWith("env:")) return el(h, "section", stage, EnvironmentView(h, focus, props, snapshot));
  if (snapshot !== null && focus.startsWith("src:")) return el(h, "section", stage, SourceView(h, focus, props, snapshot));
  if (snapshot !== null && focus.startsWith("cause:")) return el(h, "section", stage, CauseView(h, focus, props, snapshot));
  const d = props.detail?.incident.id === focus ? props.detail : null;
  const i = snapshot?.incidents.find((x) => x.id === focus) ?? d?.incident;
  if (snapshot === null || i === undefined) return el(h, "section", stage, el(h, "div", { class: "page" }, el(h, "p", { class: "quiet-note" }, "Loading…")));
  if (props.investigation !== null && d !== null) return el(h, "section", stage, InvestigationView(h, i, d, props.investigation, props, snapshot));
  const group = snapshot.workGroups?.find((g) => g.lead === i.id);
  if (group && !props.memberView && !props.investigation) return el(h, "section", stage, GroupWorkspace(h, model, i, d, props, snapshot, group));
  if (d && props.memberView) {
    const investigations = d.investigations.filter((j) => (j.subject ?? i.id) === i.id && !j.members?.length);
    const pooled = new Set(d.investigations.filter((j) => j.members?.length).map((j) => j.jobId));
    const member = { ...d, investigations, findings: d.findings.filter((f) => (f.subject ?? i.id) === i.id && !pooled.has(f.jobId ?? "")),
      history: d.history.filter((e) => (e.subject ?? i.id) === i.id && !pooled.has(String(e.data.job))) };
    return el(h, "section", stage, ProblemView(h, model, i, member, props, snapshot));
  }
  return el(h, "section", stage, ProblemView(h, model, i, d, props, snapshot));
});
