/**
 * An app's checkout, read through Git. Nothing here changes what is checked out: `fetch` updates remote-tracking refs
 * only, and a worktree is a separate folder under the data directory. A commit that is missing locally is fetched
 * for, at most once per `FETCH_EVERY_MS` per checkout, so a deployed revision is readable without the owner's help.
 */
import { Effect } from "effect";
import { clock } from "./clock.ts";
import { run as exec, type Result } from "./exec.ts";
import { clean } from "./redact.ts";

export const FETCH_EVERY_MS = 600_000;
const fetched = new Map<string, number>();

export const git = (checkout: string, args: ReadonlyArray<string>, timeoutMs = 30_000) => exec("git", ["-C", checkout, ...args], { timeoutMs });
const ok = (r: Result) => r.code === 0;
/** A commit-ish this module passes to Git: a SHA, or a branch or tag name. Never an option. */
export const refName = (value: string) => /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,199}$/.test(value) && !value.includes("..") && !value.endsWith(".lock");

/** Whether the checkout has this commit. */
export const has = (checkout: string, sha: string) => Effect.map(git(checkout, ["cat-file", "-e", `${sha}^{commit}`], 10_000), ok);

/**
 * Fetches every remote's branches into the checkout's remote-tracking refs. Throttled per checkout on the service's
 * monotonic clock unless forced; returns whether a fetch ran and succeeded.
 */
export const fetchRemotes = Effect.fnUntraced(function* (checkout: string, force = false) {
  const last = fetched.get(checkout);
  if (!force && last !== undefined && clock.mono() >= last && clock.mono() - last < FETCH_EVERY_MS) return false;
  fetched.set(checkout, clock.mono());
  return ok(yield* git(checkout, ["fetch", "--quiet", "--all", "--prune", "--no-tags"], 120_000)); });

/** The commit when the checkout has it, fetching once (throttled) when it does not. */
export const ensure = Effect.fnUntraced(function* (checkout: string, sha: string) {
  if (yield* has(checkout, sha)) return true;
  return (yield* fetchRemotes(checkout)) && (yield* has(checkout, sha)); });

/** Whether `older` is reachable from `newer`; null when Git cannot say (a commit is missing). */
export const contains = Effect.fnUntraced(function* (checkout: string, newer: string, older: string) {
  const r = yield* git(checkout, ["merge-base", "--is-ancestor", older, newer], 10_000);
  return r.code === 0 ? true : r.code === 1 ? false : null; });

export interface Commit {
  readonly sha: string; readonly parent: string | null; readonly committedAt: number; readonly author: string; readonly subject: string;
  readonly files: number; readonly insertions: number; readonly deletions: number; readonly paths: ReadonlyArray<string>;
}

/** Commits as `git log` lists them for these arguments (a range, a ref, `-n`), newest first, with what each changed. */
export const log = Effect.fnUntraced(function* (checkout: string, args: ReadonlyArray<string>) {
  const r = yield* git(checkout, ["log", "--format=%x1e%H%x1f%P%x1f%ct%x1f%an%x1f%s", "--numstat", ...args]);
  if (!ok(r)) return null;
  return r.stdout.split("\x1e").filter((chunk) => chunk.trim()).map((chunk): Commit => {
    const [head = "", ...stats] = chunk.trim().split("\n");
    const [sha = "", parents = "", seconds = "0", author = "", subject = ""] = head.split("\x1f");
    let insertions = 0, deletions = 0;
    const changed = stats.map((line) => line.split("\t")).filter((cells) => cells.length === 3);
    for (const [added, removed] of changed) {
      if (/^\d+$/.test(added!)) insertions += Number(added);
      if (/^\d+$/.test(removed!)) deletions += Number(removed);
    }
    return {
      sha, parent: parents.split(" ")[0] || null, committedAt: Number(seconds) * 1000, author: clean(author, 80), subject: clean(subject, 240),
      files: changed.length, insertions, deletions, paths: changed.slice(0, 30).map((cells) => clean(cells[2]!, 200)) };
  }); });

/** The web address of the checkout's repository on its host (from the `origin` remote), or null for a local one. */
export const webBase = Effect.fnUntraced(function* (checkout: string) {
  const r = yield* git(checkout, ["remote", "get-url", "origin"], 10_000);
  const m = ok(r) ? /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(r.stdout.trim()) : null;
  return m && !r.stdout.trim().startsWith("/") && !r.stdout.trim().startsWith("file:") ? `https://${m[1]}/${m[2]}/${m[3]}` : null; });
