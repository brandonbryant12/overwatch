/**
 * The inbox rail: the rows as frozen when the owner last looked, by group, with what waits behind "N new". Rows never
 * move while shown; the owner's own actions remove and restore them, and `r` releases what waits.
 */
import { Effect, Schema, Stream } from "effect";
import { Snapshot } from "../domain/Overwatch.ts";
import { hrefOf } from "../route.ts";
import * as m from "../model.ts";
import { Command, CompletedMount, defineView, Dom, el, emit, type H, Mount, type Step, TaggedEnum } from "../ui.ts";
import { headlineOf, pullStanding, sinceLine } from "../story.ts";
import { ClearIcon } from "./Glyphs.ts";

const Group = Schema.Literals(m.GROUPS);
const Rows = Schema.Array(Schema.String);

export const Props = Schema.Struct({
  snapshot: Schema.NullOr(Snapshot),
  shown: Schema.NullOr(Schema.Struct({ needsYou: Rows, new: Rows, working: Rows, quiet: Rows })),
  collapsed: Schema.Struct({ needsYou: Schema.Boolean, new: Schema.Boolean, working: Schema.Boolean, quiet: Schema.Boolean }),
  focus: Schema.NullOr(Schema.String),
});
export type Props = typeof Props.Type;

export const Model = Schema.Struct({});
export type Model = typeof Model.Type;
export const init: Model = {};

export const Message = TaggedEnum({
  ClickedRow: { id: Schema.String },
  ClickedRaise: { id: Schema.String },
  ClickedPending: {},
  ToggledGroup: { group: Group, open: Schema.Boolean },
  CompletedMount: { name: Schema.String },
});
export type Message = typeof Message.Type;

export const Events = TaggedEnum({
  Picked: { id: Schema.String },
  Raised: { id: Schema.String },
  RequestedRefresh: {},
  Toggled: { group: Group, open: Schema.Boolean },
});
export type Events = typeof Events.Type;

export const update = (model: Model, message: Message): Step<Model, Message, Events> =>
  Message.match(message, {
    ClickedRow: ({ id }) => emit(model, Events.Picked({ id })),
    ClickedRaise: ({ id }) => emit(model, Events.Raised({ id })),
    ClickedPending: () => emit(model, Events.RequestedRefresh()),
    ToggledGroup: ({ group, open }) => emit(model, Events.Toggled({ group, open })),
    CompletedMount: () => ({ model }),
  });

/**
 * A group's button says its new state the moment it is pressed, before the next render: a script that opens every
 * group by pressing each closed one in a loop sees each press take effect.
 */
const ShowPress = Mount.defineStream("ShowPress", {
  messages: [CompletedMount],
  execute: ({ element }) =>
    Stream.callback<never>(() =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const press = () => element.setAttribute("aria-expanded", element.getAttribute("aria-expanded") === "true" ? "false" : "true");
          element.addEventListener("click", press);
          return press;
        }),
        (press) => Effect.sync(() => element.removeEventListener("click", press)),
      )),
});

/** The row put in focus scrolls into view, as little as needed. */
export const RevealRow = Command.define("RevealRow", {
  args: { id: Schema.String },
  messages: [Message.CompletedMount],
  execute: ({ id }) =>
    Dom.scrollIntoView(`[data-item-id="${CSS.escape(id)}"]`, { block: "nearest" }).pipe(
      Effect.ignore,
      Effect.as(Message.CompletedMount({ name: "RevealRow" })),
    ),
});

const EMPTY: Record<m.Group, string> = {
  needsYou: "Nothing is waiting for you",
  new: "Nothing new",
  working: "No agent work queued",
  quiet: "Nothing has gone quiet",
};

export const view = defineView<Model, Message, Props>((_model, { snapshot, shown, collapsed, focus }, h) => {
  const pending = snapshot !== null && shown !== null ? m.pendingLabel(m.staged(shown, snapshot.inbox)) : null;

  const row = (id: string, group: m.Group) => {
    const lead = snapshot?.incidents.find((x) => x.id === id);
    const workspace = snapshot?.workGroups?.find((g) => g.lead === id);
    const title = workspace && snapshot?.sharedCauses?.find((c) => workspace.causes.includes(c.id))?.title;
    const i = workspace && lead?.group !== group
      ? snapshot?.incidents.find((x) => workspace.members.includes(x.id) && x.group === group) ?? lead : lead;
    if (snapshot === null || i === undefined) return null;
    const unseen = i.lastSeq > (i.seenSeq ?? 0) && i.group !== "quiet";

    const left = !(snapshot.inbox.groups[group] ?? []).includes(id);
    // One line of why it is where it is: a raise, a return, work under way, then how far its fix has got, then the release it began after.
    // Tied to other problems by a shared cause: said after the release it began after, or on its own.
    const others = Math.max(0, ...(snapshot.sharedCauses ?? []).filter((c) => c.members.includes(id)).map((c) => c.members.length - 1));
    const began = sinceLine(i.since);
    const cause = others > 0 ? (began !== null ? `${began} · one of ${others + 1}` : `Shares a cause with ${others} other${others === 1 ? "" : "s"}`) : began;
    const why = i.raised === true ? el(h, "div", { class: ["why", "back"] }, i.raisedWhy ?? "You raised it")
      : i.returned != null && i.way == null ? el(h, "div", { class: ["why", "back"] }, i.returned.reason)
      : group === "working" ? el(h, "div", { class: ["why", "working"] }, el(h, "span", { class: "orbit", attrs: { "aria-hidden": "true" } }), "An agent is on it")
      : i.pull != null ? el(h, "div", { class: ["why", i.pull.outcome === "held" && "good"] }, pullStanding(i.pull))
      : cause !== null ? el(h, "div", { class: "why" }, cause)
      : null;
    return el(
      h,
      "div",
      {
        class: ["row", `sev-${i.severity}`, focus === id && "focused", unseen && "unseen", left && "left"],
        attrs: { "data-item-id": id, role: "option", "aria-selected": String(focus === id), title: title || i.title },
        on: [h.Key(id), h.OnClick(Message.ClickedRow({ id }))],
      },
      el(h, "span", { class: "sev-dot", attrs: { "aria-label": i.severity === "error" ? "error" : i.severity === "warn" ? "warning" : i.severity } }),
      el(
        h,
        "div",
        { class: "row-body" },
        el(h, "div", { class: "title" }, title || headlineOf(i), workspace ? ` · ${workspace.members.length} issues` : ""),
        el(
          h,
          "div",
          { class: "meta" },
          el(h, "span", { class: "place" }, `${i.app} ${i.environment}`),
          el(h, "span", { class: ["count", !i.exact && "bound"], attrs: { title: i.exact ? "exact count" : "at least: part of the time was not fully read" } }, m.countText(i.count, i.exact)),
          el(h, "span", {}, m.ago(i.lastMs, snapshot.atMs)),
        ),
        why,
      ),
      // Quiet and New rows can be raised in place: worth a look, so into Needs you.
      !workspace && (group === "quiet" || group === "new") && i.raised !== true &&
        el(h, "button", { class: "row-raise", attrs: { type: "button", "data-raise": id, title: "Raise to Needs you (e)" }, on: [h.OnClick(Message.ClickedRaise({ id }))] }, "Raise"),
    );
  };

  const groupOf = (g: m.Group, rows: ReadonlyArray<string>, h_: H<Message>) => {
    const open = !collapsed[g];
    const panel = `inbox-${g}-rows`;
    return el(
      h_,
      "section",
      { class: ["group", g], attrs: { "data-group": g }, on: [h_.Key(g)] },
      el(
        h_,
        "button",
        {
          class: "group-head",
          attrs: { "data-toggle": g, "data-panel-open": open ? "" : undefined, type: "button", "aria-expanded": String(open), "aria-controls": open ? panel : undefined },
          on: [h_.OnClick(Message.ToggledGroup({ group: g, open: !open })), h_.OnMount(ShowPress())],
        },
        el(h_, "span", { class: "caret", attrs: { "aria-hidden": "true" } }),
        el(h_, "span", { class: "group-name" }, m.GROUP_LABEL[g]),
        el(h_, "span", { class: "group-count" }, String(rows.length)),
      ),
      el(
        h_,
        "div",
        { class: "group-rows", attrs: { "data-open": open ? "" : undefined, "data-closed": open ? undefined : "", id: panel }, on: [h_.Hidden(!open)] },
        ...(rows.length ? rows.map((id) => row(id, g)) : [el(h_, "div", { class: "group-empty" }, EMPTY[g])]),
      ),
    );
  };

  const groups = () => {
    if (snapshot === null || shown === null) {
      return [el(h, "div", { class: "loading" }, el(h, "span", { class: "bar" }), el(h, "span", { class: "bar" }), el(h, "span", { class: "bar" }))];
    }
    if (m.GROUPS.every((g) => shown[g].length === 0)) {
      return [
        el(
          h,
          "div",
          { class: "empty-inbox" },
          ClearIcon(h),
          el(h, "b", {}, "Nothing needs you"),
          el(h, "span", {}, "New problems appear here as they are counted."),
        ),
      ];
    }
    return m.GROUPS.map((g) => groupOf(g, shown[g], h));
  };

  return el(
    h,
    "section",
    { class: "rail", attrs: { "aria-label": "Inbox" } },
    el(
      h,
      "div",
      { class: "rail-head" },
      el(h, "h2", { class: "side-title" }, "Inbox"),
      el(
        h,
        "button",
        {
          class: ["pending", pending !== null && !pending.attention && "moves"],
          attrs: { type: "button", "data-pending": "", "data-pending-count": String(pending?.count ?? 0) },
          on: [h.Hidden(pending === null || pending.count === 0), h.OnClick(Message.ClickedPending())],
        },
        ...(pending === null ? [] : [`${pending.text} `, el(h, "kbd", {}, "r")]),
      ),
    ),
    snapshot && el(h, "details", { class: "review-list", attrs: { open: "", "data-review-list": "" } },
      el(h, "summary", {}, "Investigations to review ", el(h, "span", { class: "group-count" }, String(snapshot.pendingReviews?.length ?? 0))),
      ...(snapshot.pendingReviews?.length ? snapshot.pendingReviews.map((job) => {
        const issue = snapshot.incidents.find((i) => i.id === job.subject);
        return el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id: job.subject, investigation: job.jobId }), "data-review-job": job.jobId }, on: [h.Key(job.jobId)] },
          el(h, "b", {}, issue ? headlineOf(issue) : job.subject),
          el(h, "span", { class: "meta" }, [issue?.environment, job.grouped ? `${job.grouped} grouped issues` : null, job.atMs ? m.ago(job.atMs, snapshot.atMs) : null,
            job.verdict === "not_real" ? "Not real" : job.verdict === "real" ? "Real" : "Uncertain"].filter(Boolean).join(" · ")));
      }) : [el(h, "p", { class: "group-empty" }, "You’re caught up.")])),
    el(h, "div", { class: "groups", attrs: { "data-groups": "" } }, ...groups()),
  );
});
