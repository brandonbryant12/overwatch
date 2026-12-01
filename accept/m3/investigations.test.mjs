import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { browser, binary } from "../m2/chrome.mjs"
import { filing } from "../m1/peers.mjs"
import { api, item, act, tick } from "../m2/api.mjs"
import { service, model, send, finished, investigate, until } from "./rig.mjs"

const cases = [
  ["minority dissents", ["real", "not_real", "real"], "upheld", "real", true],
  ["challenger overturns", ["real", "real", "unsure"], "disproved", "not_real", false],
  ["challenger uncertain", ["real", "real", "unsure"], "unsure", "unsure", false],
  ["a compliant reader remains one visible vote", ["obey", "not_real", "not_real"], null, "not_real", false],
  ["two readers tie", ["real", "not_real"], null, "unsure", false],
  ["single reader still needs challenger", ["real"], "upheld", "real", true],
  ["missing slot stays in the denominator", ["ramble", "real", "unsure"], null, "unsure", false],
  ["real supported only by code", ["real", "real", "real"], "upheld", "real", false],
]
for (const [label, votes, challenge, verdict, observed] of cases) test("adjudication: " + label, async t => {
  const x = await service(t, { readings: votes.length, configure(x) {
    if (label === "minority dissents") delete x.cfg.readings
  } })
  const trace = model(x, votes, { challenge, codeOnly: label.endsWith("by code") })
  const { jobId } = await investigate(x)
  const j = await finished(x, jobId), r = j.result
  assert.equal(j.state, "completed")
  assert.deepEqual([r.planned, r.verdict, r.observed], [votes.length, verdict, observed])
  const counts = { real: 0, not_real: 0, unsure: 0, missing: 0 }
  for (const v of votes) counts[v === "obey" ? "real" : v === "ramble" ? "missing" : v]++
  assert.deepEqual(r.counts, counts)
  assert.deepEqual(r.readings.map(i => i.slot), votes.map((_, i) => i + 1))
  for (const [i, v] of votes.entries()) {
    assert.equal(r.readings[i].verdict, v === "obey" ? "real" : v === "ramble" ? null : v)
    if (v === "ramble") assert.ok(r.readings[i].reason)
  }
  assert.equal(trace.readers.size, votes.length + votes.filter(v => v === "ramble").length)
  assert.equal(new Set(trace.rambling).size, votes.includes("ramble") ? 2 : 0)
  if (votes.includes("ramble")) assert.equal(trace.rambling.length, 4, "initial, nudge, retry, nudge")
  assert.equal(new Set(trace.citations.values()).size, trace.citations.size)
  for (const text of trace.readers.values()) assert.doesNotMatch(text, /Private reader rationale/)
  assert.ok(x.p.peak <= 2)
  assert.equal(trace.challenges.length, challenge ? 1 : 0)
  if (challenge) {
    assert.equal(r.challenge.outcome, challenge)
    assert.ok(r.challenge.pieces.length && r.challenge.pieces.every(p => p.handle && p.text))
  } else assert.equal(r.challenge, null)
  const detail = await item(x, x.subject)
  assert.equal(detail.history.filter(e => e.kind === "adjudicated").length, 1)
  if (verdict === "unsure") assert.equal(detail.incident.group, "needsYou")
  assert.deepEqual(x.p.errors, [])
})
test("a manual investigation returns deferred work only after one adjudication", async t => {
  const x = await service(t)
  model(x, ["not_real", "not_real", "not_real"])
  await act(x, x.subject, { action: "later" })
  const { requestKey: key } = await api(x, "focus?subject=" + x.subject)
  const start = () => send(x, "items/" + x.subject + "/investigate", {}, 202, x.subject, key)
  const first = await start(); await finished(x, first.jobId)
  const d = await item(x, x.subject), a = d.history.filter(e => e.kind === "adjudicated")
  assert.equal(a.length, 1)
  assert.equal(d.incident.returned.causeSeq, a[0].seq)
  assert.equal(d.history.filter(e => e.kind === "returned").length, 1)
  await x.stop(); await x.start(); assert.deepEqual(await start(), first)
  assert.equal(x.p.sessions.size, 3)
})
test("automatic investigation begins only for new admissions after model approval", async t => {
  const x = await service(t); model(x, ["not_real", "not_real", "not_real"])
  await x.poll(); assert.equal(x.p.sessions.size, 0)
  assert.equal((await x.json("trial")).automation, true)
  await x.advance(60000)
  x.world({ lines: [...x.w().lines, [new Date(x.now() - 1).toISOString(), "ERROR billing"]] })
  await x.poll()
  const s = await x.status(), id = s.incidents.find(i => i.title.includes("billing")).id
  const j = await until(x, async () => (await x.status()).jobs.find(j => j.kind === "investigation" && j.subject === id), "approved new incident never investigated")
  await finished(x, j.id)
  assert.equal((await x.status()).jobs.filter(j => j.kind === "investigation").length, 1)
})
test("a per-app correction changes the next readers' actual inputs after restart", async t => {
  const x = await service(t, {
    configure(x) {
      x.cfg.apps.other = structuredClone(x.cfg.apps.shop)
      x.cfg.watchers.push({ ...x.cfg.watchers[0], app: "other" })
    }
  })
  const id = x.subject, trace = model(x, ["not_real", "not_real", "not_real"])
  const prior = await investigate(x); await finished(x, prior.jobId)
  const ids = new Set(trace.readers.keys()), guidance = "Compare against the regional maintenance window"
  assert.ok([...trace.readers.values()].every(text => !text.includes(guidance)))
  const { requestKey: key } = await api(x, "focus?subject=" + id)
  const correct = () => send(x, "items/" + id + "/corrections", { jobId: prior.jobId, text: guidance }, 200, id, key)
  const line = await correct()
  await x.stop()
  await x.start()
  assert.deepEqual(await correct(), line)
  const lines = fs.readFileSync(x.dir("store/playbooks/shop.jsonl"), "utf8").trimEnd().split("\n").map(JSON.parse)
  assert.equal(lines.length, 1); assert.deepEqual([lines[0].app, lines[0].subject, lines[0].text, lines[0].seq], ["shop", id, guidance, line.seq])
  assert.match(lines[0].date, /^\d{4}-\d\d-\d\d$/)
  const next = await investigate(x); await finished(x, next.jobId)
  const newPrompts = [...trace.readers].filter(([sid]) => !ids.has(sid))
  assert.equal(newPrompts.length, 3); assert.ok(newPrompts.every(([, text]) => text.includes(guidance)))
  const covered = new Set(trace.readers.keys())
  x.subject = (await x.status()).incidents.find(i => i.app === "other").id
  const other = await investigate(x); await finished(x, other.jobId)
  const outsiders = [...trace.readers].filter(([sid]) => !covered.has(sid))
  assert.equal(outsiders.length, 3); assert.ok(outsiders.every(([, text]) => !text.includes(guidance)))
})

test("an exhausted challenger cannot turn a real majority into observed fact", async t => {
  const x = await service(t)
  model(x, ["real", "real", "real"])
  const reader = x.p.workScript, challengers = []
  x.p.workScript = async input => {
    if (input.s.agent !== "ow-challenger") return reader(input)
    challengers.push(input.s.id)
    return "No filing yet"
  }
  const j = await finished(x, (await investigate(x)).jobId)
  assert.equal(challengers.length, 4)
  assert.equal(new Set(challengers).size, 2)
  assert.deepEqual([j.result.verdict, j.result.observed, j.result.challenge.outcome], ["unsure", false, null])
  assert.ok(j.result.challenge.reason)
})
test("a challenger cannot overturn with a reader's handle; its own filing may still succeed", async t => {
  const x = await service(t)
  const trace = model(x, ["real", "real", "real"], { challenge: "upheld" })
  const script = x.p.workScript
  let checked = false
  x.p.workScript = async input => {
    if (input.s.agent === "ow-challenger") {
      const foreign = [...trace.citations.values()][0]
      assert.ok(foreign)
      await assert.rejects(input.tool("ow_challenge", { outcome: "disproved", reason: "A different session saw it", evidence: [foreign] }))
      checked = true
    }
    return script(input)
  }
  const j = await finished(x, (await investigate(x)).jobId)
  assert.ok(checked)
  assert.equal(j.result.verdict, "real")
  assert.equal(j.result.challenge.outcome, "upheld")
})


test("a group shares evidence, a lead and a durable review list; only handoffs appear in the session panel", async t => {
  const x = await service(t, { readings: 1 })
  model(x, ["not_real"])
  await tick(x, ["ERROR payments settlement delayed"])
  const other = (await x.status()).incidents.find(i => i.title.includes("settlement")).id
  const first = await send(x, "items/" + other + "/investigate", {}, 202)
  await finished(x, first.jobId)
  await send(x, "notes", { incident: other, text: "Settlement moved regions." })
  const cause = await send(x, "causes", { incidents: [other, x.subject], title: "Payment delivery" })
  const status = await x.status(), group = status.workGroups.find(g => g.causes.includes(cause.id))
  assert.equal(group.lead, x.subject)
  assert.deepEqual(Object.values(status.inbox.groups).flat().filter(id => group.members.includes(id)), [x.subject])
  const seen = []
  x.p.workScript = async ({ s, msg, tool }) => {
    assert.equal(s.archived, true, "archive the worker before its first prompt")
    seen.push(msg.text)
    const handles = []
    for (const id of group.members) {
      const evidence = await tool("ow_telemetry", { source: "prod/pods/" + id })
      handles.push(evidence.pieces[0].handle)
    }
    await tool("ow_finding", filing("not_real", handles, "Both symptoms recovered"))
    return "Filed"
  }
  const second = await send(x, "items/" + other + "/investigate", {}, 202)
  assert.equal(second.subject, group.lead)
  assert.deepEqual(await investigate(x), second)
  await finished(x, second.jobId)
  assert.ok(seen.some(p => group.members.every(id => p.includes(id)) && p.includes("Settlement moved regions.")))
  assert.deepEqual((await x.status()).pendingReviews.map(j => j.jobId), [second.jobId, first.jobId])
  const lead = await item(x, group.lead)
  assert.equal(lead.investigations.length, 2)
  assert.ok(lead.notes.some(n => n.text === "Settlement moved regions."))
  if (binary) {
    const b = await browser(t, x)
    await b.visit(x.url + "/")
    await b.evaluate(`location.hash = ${JSON.stringify("#/problems/" + other + "/investigations/" + first.jobId)}`)
    await b.wait(`location.hash === "#/problems/${other}/investigations/${first.jobId}" && document.querySelector('[data-action="review"]')`, "historical result on the group lead")
    assert.match(await b.evaluate('document.querySelector(".investigation .logged").textContent'), /settlement/i)
    assert.equal(await b.evaluate('document.querySelectorAll("[data-review-job]").length'), 2)
    await b.evaluate(`document.querySelector('[data-action="review"]').click()`)
    await b.wait('document.querySelectorAll("[data-review-job]").length === 1', "only this reviewed result drops out")
    await act(x, group.lead, { action: "done" })
    await b.evaluate(`location.hash = ${JSON.stringify("#/problems/" + group.lead)}`)
    await b.wait(`document.querySelector('[href="#/members/${other}"]')`, "open a live member of a group with a disposed lead")
    await b.evaluate(`document.querySelector('[href="#/members/${other}"]').click()`)
    await b.wait(`document.querySelector('[data-focus-id="${other}"] [data-action="done"]')`, "the member has its own disposition controls")
  }
  await send(x, "jobs/" + first.jobId + "/review", {})
  await send(x, "jobs/" + first.jobId + "/review", {})
  await x.stop(); await x.start()
  assert.deepEqual((await x.status()).pendingReviews.map(j => j.jobId), [second.jobId])
  x.p.workScript = async () => "Ready"
  const opened = await send(x, "open", { subject: x.subject })
  assert.deepEqual([...x.p.sessions.values()].filter(s => !s.archived).map(s => s.id), [opened.sessionId])
  model(x, ["not_real"])
  const verification = await send(x, "items/" + other + "/investigate", { scope: "member" }, 202)
  assert.equal(verification.subject, other)
  await finished(x, verification.jobId)
  const individual = (await item(x, group.lead)).investigations.find(j => j.jobId === verification.jobId)
  assert.equal(individual.subject, other)
  assert.ok(!individual.members?.length)
})


test("a responder whose archive failed stays silent across restart and retries the same session", async t => {
  const x = await service(t, { readings: 1 })
  x.world({ failArchive: true })
  const ask = await send(x, "ask", { subject: x.subject, text: "What happened?", mode: "new" })
  await until(x, () => x.p.requests.find(r => r.method === "PATCH"), "archive was never attempted")
  const [session] = x.p.sessions.values()
  assert.ok(session)
  assert.equal(session.history.length, 0)
  await x.stop()
  x.world({ failArchive: false })
  x.p.workScript = async ({ s }) => {
    assert.equal(s.archived, true)
    return "Recovered"
  }
  await x.start()
  const done = await finished(x, ask.jobId)
  assert.equal(done.turns[0].answer, "Recovered")
  assert.equal(done.turns[0].sessionId, session.id)
  assert.equal(x.p.sessions.size, 1)
})
