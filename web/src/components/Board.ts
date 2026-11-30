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
    el(h, "div", { class: "home-columns" }, WhatChanged(h, props, handlers), ComingUp(h, snapshot, now)),
  );
};

/** One app: its environments side by side, then how they differ: releases, problems seen in one place, blind spots. */
export const AppPage = <M>(h: H<M>, app: string, props: BoardProps) => {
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
  );
};
