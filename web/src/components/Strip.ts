/**
 * The apps navigator in the sidebar: each watched app with its environments, each environment's health aged on the
 * page's own clock, time left on its capacity and a staging check. Always on screen, so "are my apps healthy?" is one
 * glance from anywhere. Nothing the page cannot vouch for is shown as measured.
 */
import { Schema } from "effect";
import { Snapshot } from "../domain/Overwatch.ts";
import * as m from "../model.ts";
import { hrefOf } from "../route.ts";
import { defineView, el, emit, type Step, TaggedEnum } from "../ui.ts";
import { ahead } from "./Outlook.ts";

export const Props = Schema.Struct({
  snapshot: Schema.NullOr(Snapshot),
  connection: Schema.Literals(["unknown", "live", "stale", "down"]),
  /** The service's clock as the page knows it, or null before it has been stated. */
  serverNow: Schema.NullOr(Schema.Number),
  focus: Schema.NullOr(Schema.String),
  /** The app open on its own page, if any. */
  app: Schema.NullOr(Schema.String),
});
export type Props = typeof Props.Type;

export const Model = Schema.Struct({});
export type Model = typeof Model.Type;
export const init: Model = {};

export const Message = TaggedEnum({ ClickedEnvironment: { subject: Schema.String } });
export type Message = typeof Message.Type;
export const Events = TaggedEnum({ Picked: { subject: Schema.String } });
export type Events = typeof Events.Type;

export const update = (model: Model, message: Message): Step<Model, Message, Events> =>
  Message.match(message, {
    ClickedEnvironment: ({ subject }) => emit(model, Events.Picked({ subject })),
  });

/** The environments of each app, in the order they are configured. */
export const appsOf = (snapshot: Snapshot): ReadonlyArray<{ readonly app: string; readonly environments: Snapshot["environments"] }> => {
  const apps = new Map<string, Array<Snapshot["environments"][number]>>();
  for (const e of snapshot.environments) apps.set(e.app, [...(apps.get(e.app) ?? []), e]);
  return [...apps].map(([app, environments]) => ({ app, environments }));
};

export const view = defineView<Model, Message, Props>((_model, { snapshot, connection, serverNow, focus, app }, h) => {
  const nav = { class: "apps-nav", attrs: { "data-strip": "", "aria-label": "Apps and environments" } };
  if (snapshot === null) return el(h, "nav", nav, el(h, "p", { class: "nav-empty" }, "Waiting for the first reading…"));
  return el(
    h,
    "nav",
    nav,
    el(h, "h2", { class: "side-title" }, "Apps"),
    ...appsOf(snapshot).map(({ app: name, environments }) =>
      el(
        h,
        "div",
        { class: "nav-app", on: [h.Key(name)] },
        el(h, "a", { class: ["nav-app-name", app === name && "current"], attrs: { href: hrefOf({ kind: "app", app: name }) } }, name),
        ...environments.map((e) => {
          const health = m.cellHealth(e, connection, serverNow);
          const errors = snapshot.incidents.filter((i) => i.app === e.app && i.environment === e.environment && i.active && i.severity === "error").length;
          const { left, signal } = ahead(snapshot, e, serverNow ?? snapshot.atMs);
          return el(
            h,
            "button",
            {
              class: ["nav-env", `h-${health}`, focus === e.subject && "current", health === "quiet" && signal?.state === "regression" && "caveat"],
              attrs: { type: "button", "data-env": e.environment, "data-app": e.app, "data-health": health, "data-subject": e.subject, title: m.healthLine(health, errors) },
              on: [h.Key(e.subject), h.OnClick(Message.ClickedEnvironment({ subject: e.subject }))],
            },
            el(h, "span", { class: "dot", attrs: { "aria-hidden": "true" } }),
            el(h, "span", { class: "nav-env-name" }, e.environment),
            el(h, "span", { class: "nav-env-word" }, health === "attention" ? `${errors} error${errors === 1 ? "" : "s"}` : health === "quiet" && signal?.state === "regression" ? "Healthy, but" : m.HEALTH_LABEL[health] ?? ""),
            left !== null && el(h, "span", { class: "nav-ahead", attrs: { title: left.long } }, left.short),
            signal?.state === "regression" &&
              el(h, "span", { class: "nav-ahead", attrs: { title: "This staging release shows a problem production does not have" } }, "new problem in this release"),
          );
        }),
      )
    ),
  );
});
