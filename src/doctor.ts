/**
 * `overwatch doctor`: every dependency, checked independently, each with the exact fix when it fails. Every check
 * runs even when another fails. Nothing is installed or changed.
 */
import { Cause, Effect, Exit, FileSystem, Path, Predicate, Schedule } from "effect";
import { HttpClient } from "effect/http";
import { randomBytes } from "node:crypto";
import { AppConfig, type Config } from "./config.ts";
import { effect, outbound, run as exec, secret } from "./exec.ts";
import { LABEL, launchctl } from "./launchd.ts";
import { validate } from "./datadog.ts";
import { kubectl } from "./kube.ts";
import { createWorkerSession } from "./worker-panel.ts";
import { after, OpenCodeClient, type OpenCode } from "./opencode.ts";
import { clean, errorText } from "./redact.ts";
import type { StoreShape } from "./store.ts";

export interface Check { id: string; ok: boolean; detail: string; fix: string | null }
export interface DoctorReport { readonly ok: boolean; readonly checks: ReadonlyArray<Check> }

/** The tools as OpenCode names them for the agent: the MCP server's name, then the tool's. */
const READ = ["ow_telemetry", "ow_code_read", "ow_code_search", "ow_history"];
/** The tools a role may use to look further than its evidence. An agent that does not allow them still works; it only cannot explore. */
const EXPLORE = ["ow_release", "ow_diff", "ow_repo", "ow_datadog", "ow_kube", "ow_cases", "ow_related"];
const glob = (pattern: string) => new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

/** A check's failure: what to say about it. */
const failed = (message: string) => Effect.fail(new Error(message));

/** OpenCode fills its catalogs after start: read again for a few seconds before deciding something is missing. */
const settled = <T, E, R>(read: Effect.Effect<ReadonlyArray<T>, E, R>, ok: (list: ReadonlyArray<T>) => boolean) =>
  read.pipe(Effect.repeat({ schedule: Schedule.spaced("250 millis"), until: ok, times: 20 }));

export const doctor = Effect.fn("doctor")(function* (store: StoreShape | null, emptyDir: string) {
  const config = yield* AppConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const checks: Check[] = [];
  const check = <R>(id: string, fix: string, probe: Effect.Effect<string, unknown, R>) => Effect.gen(function* () {
      const exit = yield* Effect.exit(probe);
      checks.push(
        Exit.isSuccess(exit) ? { id, ok: true, detail: clean(exit.value, 500), fix: null } : { id, ok: false, detail: errorText(Cause.squash(exit.cause)), fix: clean(fix, 500) }); });
  const ok = (command: string, args: string[], what: string) => Effect.gen(function* () {
      // A call that may reach a host (gh) is an outbound effect: it needs a recorded intent, so the database.
      if (outbound(command, args) && !store) return yield* failed(`${what} needs the database: run doctor with the service running, or with it stopped`);
      const r = outbound(command, args) ? yield* effect(yield* store!.permit("host", null, { doctor: what }), command, args, { timeoutMs: 20_000 }) : yield* exec(command, args, { timeoutMs: 20_000 });
      if (r.code !== 0) return yield* failed(`${what}: ${(r.stderr || r.stdout).trim().slice(0, 200) || `exit ${r.code}`}`);
      return r.stdout.trim().split("\n")[0] ?? ""; });

  yield* check("node", "Install Node 24, or 22.16 or newer", Effect.suspend(() => {
    const [major, minor] = process.versions.node.split(".").map(Number);
    return major! >= 24 || (major === 22 && minor! >= 16) ? Effect.succeed(`Node ${process.version}`) : failed(`Node ${process.version} cannot roll back a failed change (it needs 22.16 or newer, or 24)`); }));
  yield* check("data", `Create ${config.dataDir} with mode 0700: mkdir -p ${config.dataDir} && chmod 700 ${config.dataDir}`, Effect.gen(function* () {
    const info = yield* fs.stat(config.dataDir).pipe(Effect.catch(() => failed(`${config.dataDir} does not exist`)));
    yield* fs.access(config.dataDir, { writable: true }).pipe(Effect.catch(() => failed(`${config.dataDir} is not writable`)));
    const mode = info.mode & 0o777;
    return mode & 0o077 ? yield* failed(`${config.dataDir} is readable by others (mode ${mode.toString(8)})`) : `${config.dataDir} is private and writable`; }));
  yield* check("git", "Install git (xcode-select --install)", ok("git", ["--version"], "git"));
  yield* check("gh", "Install the GitHub CLI (gh) and sign in: gh auth login", Effect.map(Effect.all([ok("gh", ["--version"], "gh"), ok("gh", ["auth", "status"], "gh auth")]), ([v, a]) => `${v}; ${a}`));
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || null;
  const registry = (process.env.npm_config_registry || "https://registry.npmjs.org/").replace(/\/+$/, "");
  yield* check("proxy", `Check the proxy (HTTPS_PROXY) and the registry setting (npm config get registry): ${registry}`, Effect.scoped(Effect.gen(function* () {
    const r = yield* http.pipe(HttpClient.withScope).get(`${registry}/-/ping`);
    yield* r.text.pipe(Effect.ignore);
    if (r.status < 200 || r.status >= 300) return yield* failed(`the registry answered ${r.status}${r.status === 401 || r.status === 403 ? ": its credentials were refused" : ""}`);
    return `registry ${registry.replace(/\/\/[^@/]*@/, "//")} answered; proxy ${proxy ? new URL(proxy).host : "none"}`; })).pipe(Effect.timeout("10 seconds")));
  yield* check("native", "Install OpenCode 2.4.1 so the opencode binary is on PATH", Effect.gen(function* () {
    const v = yield* ok("opencode", ["--version"], "opencode --version");
    if (!/(?:^|[^\d.])2\.\d+\.\d+/.test(v)) return yield* failed(`unexpected version: ${v}`);
    return v.startsWith("opencode") ? v : `opencode ${v}`; }));

  const oc = yield* (yield* OpenCodeClient).connect;
  const need: Effect.Effect<OpenCode, Error> = oc ? Effect.succeed(oc) : failed("OpenCode is not configured (opencode.url) and has not registered itself");
  yield* check("opencode", `Start OpenCode (opencode serve) at ${config.opencode.url ?? "the configured opencode.url"}`, Effect.gen(function* () { return `OpenCode ${(yield* (yield* need).info).version ?? "answering"}`; }));
  yield* check("model", `Check that the model ${config.opencode.model ?? "(opencode.model)"} answers in OpenCode`, Effect.gen(function* () {
    const peer = yield* need, session = `ses_${randomBytes(12).toString("hex")}`, message = `msg_${randomBytes(12).toString("hex")}`;
    if (!store) return yield* failed("the model check needs the database: run doctor with the service running, or with it stopped");
    yield* createWorkerSession(peer, store, yield* store.permit("peer", null, { doctor: session }), { id: session, title: "Overwatch doctor check", agent: "ow-investigator", model: config.opencode.model, directory: emptyDir });
    yield* peer.prompt(yield* store.permit("peer", null, { doctor: message }), session, { id: message, text: "Reply with one word: ready." });
    const done = yield* peer.messages(session).pipe(Effect.map((history) => after(history, message)), Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (a) => a.idle }), Effect.timeoutOption("2 minutes"));
    if (done._tag === "None") return yield* failed(`the model ${config.opencode.model} did not answer within two minutes`);
    if (done.value.outcome === "failed" || !done.value.said.trim()) return yield* failed(`the model ${config.opencode.model} gave no answer`);
    return `${config.opencode.model} answered`; }));
  // Each role Overwatch runs: its own filing tool allowed, everything else denied. The investigator keeps the id "agent".
  const fixer = Object.values(config.apps).some((a) => a.fixes), read = config.databases.length ? [...READ, "ow_db"] : READ;
  const roles: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
    ["agent", "ow-investigator", [...read, "ow_finding"]], ["agent:challenger", "ow-challenger", [...read, "ow_challenge"]],
    ["agent:responder", "ow-responder", read], ...(fixer ? [["agent:fixer", "ow-fixer", ["ow_telemetry", "ow_proposal"]] as const] : [])];
  // The catalog fills all at once: wait for it once (until the investigator, always configured, is in it), then judge every role from that read.
  const agents = yield* Effect.cached(Effect.flatMap(need, (peer) => settled(peer.agents(emptyDir), (l) => l.some((a) => a.id === "ow-investigator"))));
  for (const [id, name, tools] of roles) {
    yield* check(id, `Add the ${name} agent (deny all, allow ${tools.map((t) => `ow_${t}`).join(", ")}) to your OpenCode configuration; see docs/setup.md`, Effect.gen(function* () {
      const agent = (yield* agents).find((a) => a.id === name || a.name === name) ?? (yield* failed(`OpenCode has no ${name} agent`));
      const rules = (Array.isArray(agent.permissions) ? agent.permissions : []) as Array<Record<string, unknown>>;
      const effectOf = (action: string) => rules.findLast((r) => glob(String(r.action ?? "")).test(action) && String(r.resource ?? "*") === "*")?.effect ?? "allow";
      const others = ["bash", "edit", "read", "webfetch", "ow_other", ...[...read, "ow_finding", "ow_challenge", "ow_proposal"].filter((t) => !tools.includes(t)).map((t) => `ow_${t}`)];
      const missing = tools.filter((t) => effectOf(`ow_${t}`) !== "allow");
      if (missing.length) return yield* failed(`${name} cannot use ${missing.map((t) => `ow_${t}`).join(", ")}`);
      for (const other of others) if (effectOf(other) !== "deny") return yield* failed(`${name} does not deny ${other}`);
      const closed = name === "ow-fixer" ? [] : EXPLORE.filter((t) => effectOf(`ow_${t}`) !== "allow");
      return `${name} can use ${tools.length} Overwatch tools and nothing else${name === "ow-fixer" ? "" : closed.length ? `; to let it explore, also allow ${closed.map((t) => `ow_${t}`).join(", ")} (docs/setup.md)` : `, and the ${EXPLORE.length} exploring tools`}`; }));
  }
  yield* check("mcp", "Add the remote MCP server ow (url …/mcp, Authorization Bearer, codemode false) to your OpenCode configuration", Effect.gen(function* () {
    const entry = (yield* settled((yield* need).mcp(emptyDir), (l) => l.some((m) => m.name === "ow" && JSON.stringify(m.status).includes("connected")))).find((m) => m.name === "ow");
    const status = entry && Predicate.isObject(entry.status) ? (entry.status as { status?: string }).status : entry?.status;
    return status !== "connected" ? yield* failed(`OpenCode's MCP server ow is ${String(status ?? "missing")}`) : "OpenCode is connected to ow"; }));
  yield* check("skill", "Add the overwatch skill to your OpenCode skills folder", Effect.gen(function* () {
    const named = (k: Readonly<Record<string, unknown>>) => k.id === "overwatch" || k.name === "overwatch";
    return (yield* settled((yield* need).skills(emptyDir), (l) => l.some(named))).some(named) ? "the overwatch skill is installed" : yield* failed("OpenCode has no overwatch skill"); }));

  let job: { program: string | null; path: string | null; proxy: string | null } | null = null;
  yield* check("launchd", "Install the launchd agent (overwatch install), or check it with: launchctl print gui/$(id -u)/" + LABEL, Effect.gen(function* () {
    const r = yield* exec(launchctl(), ["print", `gui/${process.getuid?.() ?? 0}/${LABEL}`], { timeoutMs: 10_000 });
    if (r.code !== 0) return yield* failed(`launchctl print failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    const field = (re: RegExp) => re.exec(r.stdout)?.[1]?.trim() ?? null;
    job = { program: field(/^\s*program = (.+)$/m), path: field(/PATH => (.+)$/m), proxy: field(/HTTPS_PROXY => (.+)$/m) };
    return `${LABEL} is ${field(/^\s*state = (.+)$/m) ?? "loaded"}`; }));
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  yield* check("launchd.paths", "Reinstall the launchd agent from a terminal where kubectl, git and opencode are on PATH", Effect.gen(function* () {
    const j = job as typeof job;
    if (!j?.path) return yield* failed("the launchd job's PATH is unknown");
    if (j.program && !(yield* exists(j.program))) return yield* failed(`the job runs ${j.program}, which does not exist`);
    const missing: string[] = [];
    for (const tool of ["kubectl", "git", "opencode"]) {
      let found = false;
      for (const dir of j.path.split(":")) if (yield* exists(path.join(dir, tool))) found = true;
      if (!found) missing.push(tool);
    }
    return missing.length ? yield* failed(`not on the job's PATH: ${missing.join(", ")}`) : "kubectl, git and opencode are on the job's PATH"; }));
  yield* check("launchd.proxy", "Reinstall the launchd agent from a terminal with the proxy settings (HTTPS_PROXY) you use", Effect.suspend(() => {
    const j = job as typeof job;
    if (!j) return failed("the launchd job's environment is unknown");
    return (j.proxy ?? null) !== proxy ? failed(`the job's HTTPS_PROXY is ${j.proxy ? "different" : "unset"}`) : Effect.succeed(proxy ? "the job uses the same proxy" : "no proxy, in the job or here"); }));

  const contexts = new Map<string, Config["sources"][number]>();
  for (const s of config.sources) if (s.kind === "kubernetes" && !contexts.has(s.context!)) contexts.set(s.context!, s);
  for (const [context, s] of contexts) {
    yield* check(`cluster:${context}`, `Sign in to ${context} (your cluster's login command), then check with: kubectl --context ${context} -n ${s.namespace} get pods`, Effect.gen(function* () {
      const r = yield* kubectl({ context, namespace: s.namespace! }, "get", ["pods", "-l", s.selector!, "-o", "json"]);
      return r.code !== 0 ? yield* failed(r.stderr.trim().slice(0, 300) || `kubectl exited ${r.code}`) : `${context} answered`; }));
  }
  for (const s of config.sources.filter((x) => x.kind === "datadog")) yield* check(`dd:${s.id}`, `Set valid Datadog keys in ${s.apiKey} and ${s.appKey} (datadog API and application keys)`, Effect.as(validate(s), `Datadog accepted the keys for ${s.id}`));
  for (const db of config.databases) {
    const bin = db.driver === "sqlite" ? "sqlite3" : db.driver === "postgres" ? "psql" : "mysql";
    yield* check(`db:${db.id}`, db.driver === "sqlite" ? `Install ${bin} and ensure ${db.file} exists` : `Install ${bin} and set ${db.dsn}`, Effect.gen(function* () {
      const v = yield* ok(bin, ["--version"], bin);
      if (db.driver === "sqlite") return (yield* exists(db.file!)) ? `${v}; ${db.file}` : yield* failed(`${db.file} does not exist`);
      return (yield* secret(db.dsn!)) ? `${v}; ${db.dsn} resolves` : yield* failed(`${db.dsn} is not set`); }));
  }
  for (const [app, { checkout }] of Object.entries(config.apps)) yield* check(`checkout:${app}`, `Clone ${app} to ${checkout}, or fix apps.${app}.checkout`, Effect.map(ok("git", ["-C", checkout, "rev-parse", "--verify", "HEAD^{commit}"], "git rev-parse"), (head) => `${checkout} at ${head.slice(0, 12)}`));
  for (const w of config.watchers) {
    const checkout = config.apps[w.app]!.checkout;
    yield* check(`deployed:${w.app}/${w.environment}`, `If the revision is unknown, use a commit-SHA image tag or set overwatch.dev/revision on each selected pod template. If it is missing locally, run git -C ${checkout} fetch.`, Effect.gen(function* () {
      const revision = store ? (yield* store.get<{ revision: string }>("SELECT revision FROM deploys WHERE app = ? AND environment = ? ORDER BY seq DESC LIMIT 1", w.app, w.environment))?.revision : undefined;
      if (!revision) return w.sources.some((s) => s.kind === "kubernetes" && s.readings.includes("workloads")) ? yield* failed("no common deployed revision has been observed yet; check the selector and run the service for one interval") : "no source reports the running revision";
      yield* ok("git", ["-C", checkout, "cat-file", "-e", `${revision}^{commit}`], `the deployed commit ${revision.slice(0, 12)} is not in ${checkout}`);
      return `the deployed commit ${revision.slice(0, 12)} is in the checkout`; }));
  }
  // The challenger and responder only matter once investigations run: they are reported, with their repair, but do
  // not fail the diagnosis on their own (an M1/M2 setup is complete without them).
  return { ok: checks.every((c) => c.ok || c.id.startsWith("agent:")), checks }; });

