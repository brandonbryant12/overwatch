/**
 * The pages that answer "are my apps healthy?": home (every app, what changed, what is coming) and one app across its
 * environments. Health is the service's, aged on the page's clock; the page only arranges and words it.
 */
import type { Snapshot } from "../domain/Overwatch.ts";
import * as m from "../model.ts";
import { hrefOf } from "../route.ts";
import { headlineOf } from "../story.ts";
import { el, type H } from "../ui.ts";
import { ahead } from "./Outlook.ts";
import { appsOf } from "./Strip.ts";

type Env = Snapshot["environments"][number];
type Inc = Snapshot["incidents"][number];

export interface BoardProps {
  readonly snapshot: Snapshot;
  readonly connection: m.Connection;
  readonly serverNow: number | null;
  readonly caughtUp: m.CaughtUp | null;
  readonly whatsNewWindow: m.WhatsNewWindow;
  readonly canUndoCaughtUp: boolean;
}

export interface BoardHandlers<M> {
  readonly onMarkCaughtUp: () => M;
  readonly onUndoCaughtUp: () => M;
  readonly onToggleWindow: () => M;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Open problems of a place, worst first: active errors, then active warnings, then the rest. */
export const problemsOf = (snapshot: Snapshot, app: string, environment?: string): ReadonlyArray<Inc> =>
  snapshot.incidents
    .filter((i) => i.app === app && (environment === undefined || i.environment === environment) && i.way == null)
    .sort((a, b) => Number(b.active) - Number(a.active) || Number(b.severity === "error") - Number(a.severity === "error") || b.lastMs - a.lastMs);

const deployOf = (snapshot: Snapshot, e: { readonly app: string; readonly environment: string }) =>
  [...snapshot.deploys].reverse().find((d) => d.app === e.app && d.environment === e.environment);

/** A problem as one line that links to it. */
export const ProblemLine = <M>(h: H<M>, i: Inc, now: number, withPlace = false) =>
  el(
    h,
    "li",
    { class: ["problem-line", `sev-${i.severity}`, !i.active && "is-quiet"], on: [h.Key(i.id)] },
    el(h, "span", { class: "sev-dot", attrs: { "aria-hidden": "true" } }),
    el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id: i.id, investigation: null }), title: i.title } }, headlineOf(i)),
    el(
      h,
      "span",
      { class: "problem-when" },
      withPlace ? `${i.environment} · ` : "",
      i.active ? `${m.countText(i.count, i.exact)} · ${m.ago(i.lastMs, now)}` : `quiet · ${m.ago(i.lastMs, now)}`,
    ),
  );

/** One environment as a card: its health in words, what it runs, and its worst open problems. */
export const EnvCard = <M>(h: H<M>, snapshot: Snapshot, e: Env, props: Pick<BoardProps, "connection" | "serverNow">, big = false) => {
  const now = props.serverNow ?? snapshot.atMs;
  const health = m.cellHealth(e, props.connection, props.serverNow);
  const open = problemsOf(snapshot, e.app, e.environment);
  const active = open.filter((i) => i.active);
  const errors = active.filter((i) => i.severity === "error").length;
  const deploy = deployOf(snapshot, e);
  const { left, signal } = ahead(snapshot, e, now);
  const shown = open.slice(0, big ? 6 : 3);
  // Healthy by its own readings, but its release shows a problem production does not have: say both.
  const caveat = health === "quiet" && signal?.state === "regression";
  return el(
    h,
    "article",
    { class: ["env-card", `h-${health}`, caveat && "caveat"], attrs: { "data-card": e.subject }, on: [h.Key(e.subject)] },
    el(
      h,
      "header",
      {},
      el(h, "a", { class: "env-card-name", attrs: { href: hrefOf({ kind: "env", app: e.app, env: e.environment }) } }, e.environment),
      el(h, "span", { class: "health-word" }, el(h, "span", { class: "dot", attrs: { "aria-hidden": "true" } }), caveat ? "Healthy, but watch this release" : m.HEALTH_LABEL[health] ?? ""),
    ),
    el(h, "p", { class: "env-card-line" }, m.healthLine(health, errors, active.length - errors)),
    deploy !== undefined && el(h, "p", { class: "env-card-rev" }, "Running ", el(h, "code", {}, deploy.revision.slice(0, 7)), deploy.previous ? el(h, "span", {}, ` · was ${deploy.previous.slice(0, 7)}`) : null),
    left !== null && el(h, "p", { class: "env-card-ahead" }, left.long),
    signal?.state === "regression" && el(h, "p", { class: "env-card-ahead" }, "This staging release has a problem production does not."),
    shown.length > 0
      ? el(h, "ul", { class: "problem-lines" }, ...shown.map((i) => ProblemLine(h, i, now)))
      : health === "quiet" ? null : el(h, "p", { class: "env-card-none" }, "Nothing recorded; health cannot be read, so problems may be missing."),
    open.length > shown.length && el(h, "a", { class: "more-link", attrs: { href: hrefOf({ kind: "env", app: e.app, env: e.environment }) } }, `${plural(open.length - shown.length, "more problem")} →`),
  );
};

/** The sentence at the top of home: the worst thing true right now, then the count of what waits for the owner. */
const verdictLine = (snapshot: Snapshot, props: BoardProps) => {
  const cells = snapshot.environments.map((e) => ({ e, health: m.cellHealth(e, props.connection, props.serverNow) }));
  const bad = cells.filter((c) => c.health === "attention");
  const blind = cells.filter((c) => ["signed_out", "stale", "partial"].includes(c.health));
  const single = appsOf(snapshot).length === 1;
  const names = (xs: ReadonlyArray<{ e: Env }>) => {
    const words = xs.map((x) => (single ? x.e.environment : `${x.e.app} ${x.e.environment}`));
    return words.length <= 2 ? words.join(" and ") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
  };
  const upper = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const blindWords = blind.map((b) => `${single ? b.e.environment : `${b.e.app} ${b.e.environment}`} is ${(m.HEALTH_LABEL[b.health] ?? "").toLowerCase()}`);
  if (props.connection === "down") return { tone: "unknown", text: "Overwatch is not answering, so health is unknown." };
  if (cells.length === 0) return { tone: "unknown", text: "Nothing is watched yet." };
  const text = bad.length ? `${upper(names(bad))} ${bad.length === 1 ? "needs" : "need"} a look${blindWords.length ? `, and ${blindWords.join(", ")}` : ""}.`
    : blind.length ? `No errors, but ${blindWords.join(", ")}.`
    : cells.every((c) => c.health === "quiet") ? `All ${single ? "environments" : "apps"} are healthy.`
    : "Health is still being read.";
  return { tone: bad.length ? "attention" : blind.length ? "partial" : "quiet", text };
};

/** What changed since the owner last caught up, as plain lines. */
const WhatChanged = <M>(h: H<M>, props: BoardProps, handlers: BoardHandlers<M>) => {
  const { snapshot, caughtUp, whatsNewWindow } = props;
  const now = props.serverNow ?? snapshot.atMs;
  const wn = m.whatsNew(snapshot, caughtUp, now, whatsNewWindow);
  const items = [...wn.groups.flatMap((g) => g.items.map((item) => ({ item, label: g.label }))), ...wn.overflow.map((item) => ({ item, label: "" }))];
  const hasCheckpoint = caughtUp !== null && caughtUp.seq <= snapshot.seq;
  const kindWord: Record<m.WhatsNewKind, string> = { fix: "Fix", returned: "Back", new: "New", change: "Released", quieted: "Quiet" };
  const href = (subject: string) => (subject.startsWith("env:") ? `#/apps/${subject.slice(4).split("/").map(encodeURIComponent).join("/")}` : hrefOf({ kind: "problem", id: subject, investigation: null }));
  return el(
    h,
    "section",
    { class: "home-block", attrs: { "data-whats-new": "" } },
    el(
      h,
      "header",
      { class: "block-head" },
      el(h, "h2", {}, wn.window === "24h" ? "What changed today" : `What changed since ${m.ago(wn.sinceAtMs, now)}`),
      el(
        h,
        "span",
        { class: "block-tools" },
        hasCheckpoint && el(h, "button", { class: "text-button", attrs: { type: "button", "data-toggle-window": "" }, on: [h.OnClick(handlers.onToggleWindow())] }, wn.window === "since" ? "Show today" : "Since I caught up"),
        props.canUndoCaughtUp && el(h, "button", { class: "text-button", attrs: { type: "button", "data-undo-caught-up": "" }, on: [h.OnClick(handlers.onUndoCaughtUp())] }, "Undo"),
        wn.count > 0 && el(h, "button", { class: "text-button", attrs: { type: "button", "data-mark-caught-up": "" }, on: [h.OnClick(handlers.onMarkCaughtUp())] }, "Mark caught up"),
      ),
    ),
    items.length === 0
      ? el(h, "p", { class: "quiet-note" }, hasCheckpoint ? "Nothing new since you caught up." : "Nothing changed in the last day.")
      : el(
        h,
        "ul",
        { class: "change-list" },
        ...items.map(({ item }) =>
          el(
            h,
            "li",
            { class: ["change", `tone-${item.tone}`], on: [h.Key(item.id)] },
            el(h, "span", { class: "change-kind" }, kindWord[item.kind]),
            el(
              h,
              "a",
              { attrs: { href: href(item.subject), "data-whats-new-item": item.id } },
              el(h, "span", { class: "change-title" }, item.kind === "change" || item.kind === "quieted" ? item.title : headlineOf({ title: item.title, headline: snapshot.incidents.find((i) => i.id === item.subject)?.headline ?? null })),
              el(h, "span", { class: "change-detail" }, item.detail),
            ),
          )
        ),
      ),
  );
};

/** What lies ahead across every app: time left on capacity, staging releases against production, recent commits. */
const ComingUp = <M>(h: H<M>, snapshot: Snapshot, now: number) => {
  const forecasts = (snapshot.outlook?.forecasts ?? []).flatMap((f) => {
    const t = m.timeLeft(f, now);
    return t || f.state === "reached" ? [{ f, text: t ? t.long : `${f.source} ${f.resource}: limit reached` }] : [];
  });
  const comparisons = (snapshot.outlook?.comparisons ?? []).filter((c) => c.state === "regression" || c.state === "no_signal");
  const commits = (snapshot.outlook?.commits ?? []).slice(0, 5);
  const lines = [
    ...forecasts.map(({ text }) => el(h, "li", { class: ["ahead-line", "tone-warn"] }, text)),
    ...comparisons.map((c) => el(h, "li", { class: ["ahead-line", c.state === "regression" ? "tone-warn" : "tone-ok"] }, m.comparisonText(c) ?? "")),
  ];
  return el(
    h,
    "section",
    { class: "home-block" },
    el(h, "header", { class: "block-head" }, el(h, "h2", {}, "Coming up")),
    lines.length ? el(h, "ul", { class: "ahead-list" }, ...lines) : el(h, "p", { class: "quiet-note" }, "No capacity runs out within a day, and no staging release shows a new problem."),
    commits.length > 0 &&
      el(
        h,
        "div",
        { class: "commits" },
        el(h, "h3", {}, "Recent commits"),
        el(
          h,
          "ul",
          { class: "commit-list" },
          ...commits.map((c) =>
            el(
              h,
              "li",
              { on: [h.Key(c.sha)] },
              el(h, "code", {}, c.sha.slice(0, 7)),
              el(h, "span", { class: "commit-subject" }, c.subject),
              el(
                h,
                "span",
                { class: "commit-where" },
                [c.deployedEnvs.length ? `in ${c.deployedEnvs.join(", ")}` : "not released", ...c.flags.filter((f) => f !== "deployed" && f !== "unreleased").slice(0, 2)].join(" · "),
              ),
            )
          ),
        ),
      ),
  );
};

/** Home: one sentence, every app's environments side by side, then what changed and what is coming. */
export const Home = <M>(h: H<M>, props: BoardProps, handlers: BoardHandlers<M>) => {
  const { snapshot } = props;
  const now = props.serverNow ?? snapshot.atMs;
  const line = verdictLine(snapshot, props);
  const waiting = snapshot.inbox.groups.needsYou.length;
  return el(
    h,
    "div",
    { class: "page home" },
    el(
      h,
      "header",
      { class: ["page-head", `tone-${line.tone}`] },
      el(h, "p", { class: "eyebrow" }, new Date(now).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })),
      el(h, "h1", { class: "headline" }, line.text),
      el(h, "p", { class: "standfirst" }, waiting ? `${plural(waiting, "problem")} ${waiting === 1 ? "waits" : "wait"} for you in the inbox.` : "Nothing waits for you in the inbox."),
    ),
    ...appsOf(snapshot).map(({ app, environments }) =>
      el(
        h,
        "section",
        { class: "app-board", on: [h.Key(app)] },
        el(h, "h2", { class: "app-board-name" }, el(h, "a", { attrs: { href: hrefOf({ kind: "app", app }) } }, app)),
        el(h, "div", { class: "env-cards" }, ...environments.map((e) => EnvCard(h, snapshot, e, props))),
      )
    ),
    SharedCauses(h, snapshot),
    Improve(h, snapshot),
    el(h, "div", { class: "home-columns" }, WhatChanged(h, props, handlers), ComingUp(h, snapshot, now)),
  );
};

/** Causes that open problems share, each a line that opens its page: several problems read as one thing to fix. */
const SharedCauses = <M>(h: H<M>, snapshot: Snapshot, app?: string) => {
  const list = (snapshot.sharedCauses ?? []).filter((c) => c.open && (app === undefined || c.app === app));
  if (!list.length) return null;
  return el(
    h,
    "section",
    { class: "home-block", attrs: { "data-shared-causes": "" } },
    el(h, "header", { class: "block-head" }, el(h, "h2", {}, "Problems that share a cause")),
    el(
      h,
      "ul",
      { class: "cause-lines" },
      ...list.map((c) => {
        const open = c.members.filter((id) => snapshot.incidents.some((i) => i.id === id && i.active && i.way == null)).length;
        return el(
          h,
          "li",
          { attrs: { "data-cause": c.id }, on: [h.Key(c.id)] },
          el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id: snapshot.workGroups?.find((g) => g.causes.includes(c.id))?.lead ?? c.members[0]!, investigation: null }) } }, c.title),
          el(h, "p", { class: "muted" }, `${plural(c.members.length, "problem")}${app === undefined ? ` in ${c.app}` : ""}, ${open} still happening · ${m.CAUSE_KIND[c.kind] ?? "A shared cause"} · ${m.CAUSE_BY[c.origin] ?? ""}`),
        );
      }),
    ),
  );
};

/**
 * What is worth improving: patterns across the last week's problems that no single problem shows, each a sentence
 * with the problems behind it. Counts of stored facts; no cause is claimed here.
 */
const Improve = <M>(h: H<M>, snapshot: Snapshot) => {
  const r = snapshot.review;
  if (r == null) return null;
  const link = (id: string) => {
    const i = snapshot.incidents.find((x) => x.id === id);
    return el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id, investigation: null }), ...(i ? { title: i.title } : {}) } }, i ? headlineOf(i) : id);
  };
  const links = (ids: ReadonlyArray<string>) => ids.slice(0, 4).flatMap((id, n) => [n > 0 ? ", " : "", link(id)]);
  const lines = [
    ...r.fixes.map((f) => el(h, "li", { class: "bad", on: [h.Key(`fix:${f.incident}:${f.number}`)] }, f.state === "did_not_hold" ? `Fix #${f.number} shipped and did not hold: ` : `Fix #${f.number} was merged more than a day ago and is still not running where the problem is: `, link(f.incident), ".")),
    ...r.slower.map((s) => el(h, "li", { on: [h.Key(`slow:${s.incident}`)] }, link(s.incident), s.kind === "slower" && s.beforeP95 != null && s.afterP95 != null ? ` (p95 ${Math.round(s.beforeP95)} ms before, ${Math.round(s.afterP95)} ms after) is still open.` : " is still open.")),
    ...r.recurring.map((x) => el(h, "li", { on: [h.Key(`again:${x.id}`)] }, link(x.id), ` keeps coming back: ${x.returns >= 2 ? `it returned ${x.returns} times` : `it was seen on ${x.days} days`} this week.`)),
    ...r.files.map((f) => el(h, "li", { on: [h.Key(`file:${f.app}:${f.path}`)] }, el(h, "code", {}, f.path), ` was changed by the commits that ${plural(f.problems.length, "problem")} point at: `, ...links(f.problems), ".")),
    ...r.releases.filter((x) => x.problems.length >= 2).map((x) => el(h, "li", { on: [h.Key(`release:${x.seq}`)] }, "Release ", el(h, "code", {}, x.revision.slice(0, 7)), ` to ${x.environment} was followed by ${plural(x.problems.length, "problem")}: `, ...links(x.problems), ".")),
  ];
  if (!lines.length) return null;
  return el(
    h,
    "section",
    { class: "home-block", attrs: { "data-improve": "" } },
    el(h, "header", { class: "block-head" }, el(h, "h2", {}, "Worth improving"), el(h, "p", { class: "muted" }, "Patterns across the last week, counted from what is stored.")),
    el(h, "ul", { class: "improve-lines" }, ...lines),
  );
};

const VERDICT_WORDS: Record<string, string> = { real: "judged real", not_real: "judged not real", unsure: "not settled" };
const dayOf = (ms: number | null | undefined) => (ms == null ? "" : new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" }));

/** What is kept from earlier work on an app: notes (lessons, outcomes of fixes) and its past investigations. */
const Learned = <M>(h: H<M>, snapshot: Snapshot, app: string, onForget?: (seq: number) => M) => {
  const notes = (snapshot.knowledge?.notes ?? []).filter((n) => n.app === app).slice(0, 12);
  const cases = (snapshot.knowledge?.cases ?? []).filter((c) => c.app === app).slice(0, 10);
  if (!notes.length && !cases.length) return null;
  return el(
    h,
    "section",
    { class: "home-block", attrs: { "data-knowledge": "" } },
    el(h, "header", { class: "block-head" }, el(h, "h2", {}, "What Overwatch knows from before"), el(h, "p", { class: "muted" }, "The next investigation of this app reads these.")),
    el(
      h,
      "div",
      { class: "home-columns" },
      el(
        h,
        "div",
        {},
        el(h, "h3", { class: "sub-title" }, "Kept notes"),
        notes.length
          ? el(
            h,
            "ul",
            { class: "notes" },
            ...notes.map((n) => {
              const about = n.incident != null ? snapshot.incidents.find((i) => i.id === n.incident) : undefined;
              return el(
                h,
                "li",
                { on: [h.Key(String(n.seq))] },
                el(h, "p", {}, n.text),
                el(
                  h,
                  "p",
                  { class: "muted" },
                  `${m.NOTE_WHO[n.origin] ?? n.origin}, ${dayOf(n.atMs)}`,
                  about && el(h, "span", {}, " · about ", el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id: about.id, investigation: null }) } }, headlineOf(about))),
                  onForget && el(h, "span", {}, " · ", el(h, "button", { class: "link", attrs: { type: "button" }, on: [h.OnClick(onForget(n.seq))] }, "Forget")),
                ),
              );
            }),
          )
          : el(h, "p", { class: "quiet-note" }, "Nothing kept yet. Agents leave a lesson when an investigation teaches one; you can leave your own on any problem."),
      ),
      el(
        h,
        "div",
        {},
        el(h, "h3", { class: "sub-title" }, "Past investigations"),
        cases.length
          ? el(
            h,
            "ul",
            { class: "case-lines" },
            ...cases.map((c) =>
              el(
                h,
                "li",
                { on: [h.Key(c.jobId)] },
                el(h, "a", { attrs: { href: hrefOf({ kind: "problem", id: c.incident, investigation: c.jobId }) } }, c.headline ?? c.title),
                el(h, "p", { class: "muted" }, `${[dayOf(c.atMs), c.environment, VERDICT_WORDS[c.verdict] ?? c.verdict].filter(Boolean).join(" · ")}${c.cause ? `: ${c.cause}` : ""}`),
              )
            ),
          )
          : el(h, "p", { class: "quiet-note" }, "Nothing has been investigated yet."),
      ),
    ),
  );
};

/** One app: its environments side by side, then how they differ: releases, problems seen in one place, blind spots. */
type Deploy = Snapshot["deploys"][number];

/** What a release contained, in a sentence: its commits and their pull requests, or why that is not known. */
export function releaseContents(d: Deploy): string {
  const r = d.release;
  if (r == null || r.state === "waiting") return "Its commits have not been read yet.";
  if (r.state === "unreadable") return "Its commits could not be read from the checkout.";
  const from = r.pulls.length ? `, from ${plural(r.pulls.length, "pull request")} ${r.pulls.map((n) => `#${n}`).join(", ")}` : "";
  if (r.kind === "rollback") return `A rollback that took out ${plural(r.commits, "commit")}${from}.`;
  return `${plural(r.commits, "commit")}${from}.`;
}

/** An app's recent releases, newest first: what each contained and which problems were first seen after it. */
const Releases = <M>(h: H<M>, snapshot: Snapshot, app: string, now: number) => {
  const list = [...snapshot.deploys].reverse().filter((d) => d.app === app && d.previous != null).slice(0, 8);
  if (!list.length) return null;
  return el(
    h,
    "section",
    { class: "home-block", attrs: { "data-releases": "" } },
    el(h, "header", { class: "block-head" }, el(h, "h2", {}, "Recent releases")),
    el(
      h,
      "ol",
      { class: "releases" },
      ...list.map((d) => {
        const after = snapshot.incidents.filter((i) => i.since?.seq === d.seq).sort((a, b) => a.firstMs - b.firstMs);
        return el(
          h,
          "li",
          { class: ["release-line", after.some((i) => i.active && i.way == null) && "has-problems"], attrs: { "data-release": d.revision }, on: [h.Key(String(d.seq))] },
          el(
            h,
            "p",
            { class: "release-head" },
            el(h, "a", { attrs: { href: hrefOf({ kind: "env", app, env: d.environment }) } }, d.environment),
            " got ",
            el(h, "code", {}, d.revision.slice(0, 7)),
            d.atMs != null && el(h, "span", { class: "muted", attrs: { title: new Date(d.atMs).toLocaleString() } }, ` ${m.ago(d.atMs, now)}`),
          ),
          el(h, "p", { class: "muted" }, releaseContents(d)),
          after.length > 0
            ? el(h, "div", {}, el(h, "p", { class: "release-after" }, `${plural(after.length, "problem")} first seen after it:`), el(h, "ul", { class: "problem-lines" }, ...after.slice(0, 5).map((i) => ProblemLine(h, i, now))))
            : el(h, "p", { class: "quiet-note" }, "No new problem was first seen after it."),
        );
      }),
    ),
  );
};

export const AppPage = <M>(h: H<M>, app: string, props: BoardProps, onForget?: (seq: number) => M) => {
  const { snapshot } = props;
  const now = props.serverNow ?? snapshot.atMs;
  const envs = snapshot.environments.filter((e) => e.app === app);
  if (!envs.length) return el(h, "div", { class: "page" }, el(h, "h1", { class: "headline" }, `No app called ${app} is watched.`));
  const health = (e: Env) => m.cellHealth(e, props.connection, props.serverNow);
  const worst = [...envs].sort((a, b) => (m.HEALTH_RANK[health(a)] ?? 9) - (m.HEALTH_RANK[health(b)] ?? 9))[0]!;
  const open = problemsOf(snapshot, app).filter((i) => i.active);
  const commits = (snapshot.outlook?.commits ?? []).filter((c) => c.app === app).slice(0, 8);
  // A problem "only here" is one whose words appear in exactly one environment of the app.
  const places = new Map<string, Set<string>>();
  for (const i of open) places.set(headlineOf(i), (places.get(headlineOf(i)) ?? new Set()).add(i.environment));
  const onlyHere = envs.map((e) => ({ e, xs: open.filter((i) => i.environment === e.environment && places.get(headlineOf(i))!.size === 1) })).filter((x) => x.xs.length);
  const blind = envs.filter((e) => !["quiet", "attention"].includes(health(e)));
  const cell = (yes: boolean) => el(h, "td", { class: yes ? "in" : "out" }, yes ? "in" : "–");
  return el(
    h,
    "div",
    { class: "page app-page" },
    el(h, "nav", { class: "crumbs" }, el(h, "a", { attrs: { href: "#/" } }, "Home"), el(h, "span", {}, app)),
    el(
      h,
      "header",
      { class: ["page-head", `tone-${health(worst)}`] },
      el(h, "h1", { class: "headline" }, app),
      el(h, "p", { class: "standfirst" }, health(worst) === "quiet" ? "Every environment is healthy." : `${worst.environment}: ${m.healthLine(health(worst), open.filter((i) => i.environment === worst.environment && i.severity === "error").length).toLowerCase()}.`),
    ),
    el(h, "div", { class: ["env-cards", "wide"] }, ...envs.map((e) => EnvCard(h, snapshot, e, props, true))),
    SharedCauses(h, snapshot, app),
    Releases(h, snapshot, app, now),
    el(
      h,
      "section",
      { class: "home-block", attrs: { "data-differ": "" } },
      el(h, "header", { class: "block-head" }, el(h, "h2", {}, "How the environments differ")),
      el(
        h,
        "table",
        { class: "rollout" },
        el(h, "thead", {}, el(h, "tr", {}, el(h, "th", {}, ""), ...envs.map((e) => el(h, "th", { attrs: { scope: "col" } }, e.environment)))),
        el(
          h,
          "tbody",
          {},
          el(h, "tr", { class: "running" }, el(h, "th", { attrs: { scope: "row" } }, "Running"), ...envs.map((e) => el(h, "td", {}, el(h, "code", {}, [...snapshot.deploys].reverse().find((d) => d.app === app && d.environment === e.environment)?.revision.slice(0, 7) ?? "unknown")))),
          ...commits.map((c) =>
            el(h, "tr", { on: [h.Key(c.sha)] }, el(h, "th", { attrs: { scope: "row" } }, el(h, "code", {}, c.sha.slice(0, 7)), " ", c.subject), ...envs.map((e) => cell(c.deployedEnvs.includes(e.environment))))
          ),
        ),
      ),
      commits.length === 0 && el(h, "p", { class: "quiet-note" }, "Commit watching is off for this app, so only the running revisions are shown."),
      el(
        h,
        "div",
        { class: "home-columns" },
        el(
          h,
          "div",
          {},
          el(h, "h3", { class: "sub-title" }, "Problems seen in only one environment"),
          onlyHere.length
            ? el(h, "div", {}, ...onlyHere.map(({ e, xs }) => el(h, "div", { class: "only-here", on: [h.Key(e.environment)] }, el(h, "p", { class: "muted" }, `Only in ${e.environment}`), el(h, "ul", { class: "problem-lines" }, ...xs.map((i) => ProblemLine(h, i, now))))))
            : el(h, "p", { class: "quiet-note" }, open.length ? "Every open problem appears in more than one environment." : "Nothing is open."),
        ),
        el(
          h,
          "div",
          {},
          el(h, "h3", { class: "sub-title" }, "What Overwatch cannot see"),
          blind.length
            ? el(h, "ul", { class: "plain-list" }, ...blind.map((e) => el(h, "li", { on: [h.Key(e.environment)] }, el(h, "a", { attrs: { href: hrefOf({ kind: "env", app, env: e.environment }) } }, e.environment), `: ${m.healthLine(health(e), 0)}.`)))
            : el(h, "p", { class: "quiet-note" }, "Every environment is read in full."),
        ),
      ),
    ),
    Learned(h, snapshot, app, onForget),
  );
};
