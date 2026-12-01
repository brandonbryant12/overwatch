/**
 * Where the owner is, as an address. The page's state that is worth keeping in a link (which app, environment,
 * source, problem and investigation is open) lives in the URL's hash, so a link, a reload, back and forward all land
 * on the same page. The hash is used rather than the path because the service serves only its own files at `/`.
 *
 *   #/                                       home: are my apps healthy, what changed, what lies ahead
 *   #/apps/shop                              one app across its environments
 *   #/apps/shop/production                   one environment
 *   #/sources/shop%2Fproduction%2Fpods        one source
 *   #/problems/inc_1                          one problem
 *   #/problems/inc_1/investigations/job_2     one investigation of that problem
 *   #/causes/cause_3                          a cause several problems share
 *
 * Pure: no view layer, no browser.
 */

export type Route =
  | { readonly kind: "home" }
  | { readonly kind: "app"; readonly app: string }
  | { readonly kind: "env"; readonly app: string; readonly env: string }
  | { readonly kind: "source"; readonly id: string }
  | { readonly kind: "problem"; readonly id: string; readonly investigation: string | null }
  | { readonly kind: "member"; readonly id: string }
  | { readonly kind: "cause"; readonly id: string };

const HOME: Route = { kind: "home" };

const decode = (part: string): string | null => {
  try {
    const value = decodeURIComponent(part);
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
};

/** A hash (with or without its `#`) as a route; anything unrecognised is home. */
export function parseRoute(hash: string | null | undefined): Route {
  const path = (hash ?? "").replace(/^#/, "").replace(/^\/+|\/+$/g, "");
  if (path === "") return HOME;
  const parts = path.split("/").map(decode);
  if (parts.some((p) => p === null)) return HOME;
  const [head, a, b, c, d] = parts as Array<string>;
  if (head === "apps" && a && !b) return { kind: "app", app: a };
  if (head === "apps" && a && b && !c) return { kind: "env", app: a, env: b };
  if (head === "sources" && a && !b) return { kind: "source", id: a };
  if (head === "members" && a && !b) return { kind: "member", id: a };
  if (head === "causes" && a && !b) return { kind: "cause", id: a };
  if (head === "problems" && a && !b) return { kind: "problem", id: a, investigation: null };
  if (head === "problems" && a && b === "investigations" && c && !d) return { kind: "problem", id: a, investigation: c };
  return HOME;
}

/** A route as the hash that names it, `#/` for home. */
export function routeHash(route: Route): string {
  const e = encodeURIComponent;
  switch (route.kind) {
    case "home": return "#/";
    case "app": return `#/apps/${e(route.app)}`;
    case "env": return `#/apps/${e(route.app)}/${e(route.env)}`;
    case "source": return `#/sources/${e(route.id)}`;
    case "member": return `#/members/${e(route.id)}`;
    case "cause": return `#/causes/${e(route.id)}`;
    case "problem": return route.investigation ? `#/problems/${e(route.id)}/investigations/${e(route.investigation)}` : `#/problems/${e(route.id)}`;
  }
}

/** The page's own state as a route: what is in focus, the app open when nothing is, and the investigation open. */
export function routeOf(focus: string | null, app: string | null, investigation: string | null, member = false): Route {
  if (focus === null) return app === null ? HOME : { kind: "app", app };
  if (focus.startsWith("env:")) {
    const rest = focus.slice(4), slash = rest.indexOf("/");
    return slash > 0 ? { kind: "env", app: rest.slice(0, slash), env: rest.slice(slash + 1) } : HOME;
  }
  if (focus.startsWith("src:")) return { kind: "source", id: focus.slice(4) };
  if (focus.startsWith("cause:")) return { kind: "cause", id: focus.slice(6) };
  return member ? { kind: "member", id: focus } : { kind: "problem", id: focus, investigation };
}

/** What a route puts in focus (the service's subject), the app it opens and the investigation it opens. */
export function stateOf(route: Route): { readonly focus: string | null; readonly app: string | null; readonly investigation: string | null; readonly member?: boolean } {
  switch (route.kind) {
    case "home": return { focus: null, app: null, investigation: null };
    case "app": return { focus: null, app: route.app, investigation: null };
    case "env": return { focus: `env:${route.app}/${route.env}`, app: null, investigation: null };
    case "source": return { focus: `src:${route.id}`, app: null, investigation: null };
    case "cause": return { focus: `cause:${route.id}`, app: null, investigation: null };
    case "member": return { focus: route.id, app: null, investigation: null, member: true };
    case "problem": return { focus: route.id, app: null, investigation: route.investigation };
  }
}

export const hrefOf = (route: Route): string => routeHash(route);
