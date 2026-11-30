import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { scenario, ledger, refs } from "./rig.mjs"

test("absence of the macOS isolation runner after calibration prevents publication", async t => {
  const { x, end } = await scenario(t, {
    beforeStart(x) {
      // Fault only the OS capability probe in this fixture. Keep the actual system binary intact.
      const preload = x.dir("missing-runner.cjs")
      fs.writeFileSync(preload, [
        'const fs = require("node:fs")',
        'const exists = fs.existsSync',
        'const flag = require("node:path").join(process.env.OW_FIXTURE, "runner-unavailable")',
        'fs.existsSync = p => p === "/usr/bin/sandbox-exec" && exists(flag) ? false : exists(p)',
        'require("node:module").syncBuiltinESMExports()',
      ].join("\n"))
      x.env.NODE_OPTIONS = "--require=" + JSON.stringify(preload)
    },
    afterFinding(x) {
      fs.writeFileSync(x.dir("runner-unavailable"), "")
    },
  })
  assert.equal(end.state, "verify_failed", end.reason)
  assert.match(end.verification[0].summary, /no isolation|sandbox-exec.*required/i)
  assert.equal(end.verification[0].exitCode, null)
  assert.deepEqual(ledger(x), [])
  assert.equal(refs(x), "refs/heads/main " + x.tip)
})

