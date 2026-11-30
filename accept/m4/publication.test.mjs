import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { scenario, git, ledger, refs, commit } from "./rig.mjs"
import { api, item } from "../m2/api.mjs"
import { until, send } from "../m3/rig.mjs"

const put = (x, p, v) => fs.writeFileSync(x.dir("checkout/" + p), v)
const add = (x, file, title) => {
  x.git("add", file)
  commit(x, title)
  return x.git("rev-parse", "HEAD")
}
const tip = (x) => git(x, "--git-dir", x.dir("remote.git"), "rev-parse", "main")
const selected = (x) => ({ kind: "revert", commit: x.selected ?? x.tip })
const held = (x) => assert.deepEqual([ledger(x).length, refs(x).includes("refs/heads/ow/fix/")], [0, false])

for (const [label, stable, changed, allow] of [
  ["outside allowlist", (x, put) => put("other", "old"), (x, put) => put("other", "new")],
  ["file mode", undefined, (x) => fs.chmodSync(x.dir("checkout/settings.json"), 0o755)],
  ["addition", undefined, (x, put) => put("extra", "new"), "extra"],
  ["deletion", (x, put) => put("extra", "old"), (x) => fs.unlinkSync(x.dir("checkout/extra")), "extra"],
  ["verify input", undefined, (x, put) => put("verify.cjs", "process.exit(0)\n")],
  ["symlink", undefined, (x) => fs.symlinkSync("settings.json", x.dir("checkout/link")), "link"],
])
  test("T " + label + " in selected inverse prevents verification and publication", async (t) => {
    const { x, end } = await scenario(t, {
      proposal: selected,
      setup: { stable, changed },
      beforeStart(x) {
        if (allow) x.cfg.apps.shop.fixes.paths.push(allow)
      },
    })
    assert.equal(end.state, "refused", end.reason)
    assert.deepEqual(end.verification, [])
    held(x)
  })
const foreign = {
  number: 419,
  url: "http://127.0.0.1/pull/419",
  headRefName: "another",
  baseRefName: "release",
  state: "OPEN",
  isDraft: false,
  body: "unrelated",
}
for (const [code, fault] of [
  ["H01", { protectionError: true }],
  ["H02", { listError: true }],
  ["H03", { listRow: foreign }],
  ["H04", { createOutput: "operation complete" }],
])
  test(code + " uncertain host reply never becomes a confirmed draft", async (t) => {
    // The API may leave the attempt pending indefinitely. Observe the host boundary, then read without driving it.
    let x, doc
    const done = scenario(t, {
      beforeStart(r) {
        x = r
        fs.writeFileSync(r.dir("host-fault.json"), JSON.stringify(fault))
      },
    }).then(
      (v) => ({ end: v.end }),
      (error) => ({ error }),
    )
    const result = await done
    if (result.error && !/no draft decision/.test(result.error.message)) throw result.error
    doc = (await item(x, x.subject)).fixes.at(-1)
    if (code === "H01")
      assert.equal(
        refs(x).includes("refs/heads/ow/fix/"),
        false,
        "pushed while branch protection was unknown",
      )
    if (code === "H02") assert.equal(ledger(x).length, 0, "created after a failed search")
    assert.notEqual(doc.state, "draft", JSON.stringify(doc.pr))
  })