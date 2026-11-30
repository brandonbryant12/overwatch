/** A crash at each host step during the owner's publication (see publish.test.ts for the rig and the action). */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { ID, oneOfEach, press, rig, run, withStore } from "./publish-rig.ts";

// A crash at each host step: a child process presses, the fake host kills it before or after the step's effect,
// and a second keypress in a fresh process reconciles from the host and finishes with one branch and one draft.
const CHILD = fileURLToPath(new URL("./publish-child.ts", import.meta.url));
for (const op of ["protect", "push", "list", "create"] as const) {
  for (const mode of ["killbefore", "kill"] as const) {
    test(`probe: killed ${mode === "kill" ? "after" : "before"} the ${op} step, the next keypress finishes with one branch and one draft`, async () => {
      const r = await rig();
      r.faults([{ op, mode }]);
      const child = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CHILD, r.file, ID], { env: r.env, encoding: "utf8" });
      assert.equal(child.signal, "SIGKILL", child.stderr);
      const step = await run(withStore(r.config.dataDir, (s) => Effect.map(s.get<{ data: string }>("SELECT data FROM fixes WHERE id = ?", ID), (row) => (JSON.parse(row!.data) as { step?: string }).step)));
      assert.ok(step, "the step's intent is recorded before it runs");
      oneOfEach(r);
      const f = await press(r);
      assert.equal(f.state, "published", f.reason ?? "");
      oneOfEach(r);
      assert.equal(r.prs().length, 1);
    });
  }
}
