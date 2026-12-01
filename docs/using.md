# Using Overwatch

What milestones 1 to 3 do: the service that watches and counts, the page that shows it, and the agents that
investigate and answer. Open the page at the
address `serve` prints (`http://127.0.0.1:7331/` by default). `bin/overwatch demo` shows all of it with a seeded
picture and contacts nothing.

## The page

The page answers, in this order: are my apps healthy, does anything need me, how is this app or environment doing,
and what is this problem. Each page opens with a sentence; detail sits below. Every page has its own address, so a
link, a reload, back and forward land on the same place (`#/apps/shop/production`, `#/problems/<id>`,
`#/problems/<id>/investigations/<job>`; see [design.md](design.md)).

- **The sidebar**, always on screen. **Apps** first: each app with its environments, each environment's health in a
  word (Healthy, *N* errors, Partly checked, Not checked lately, Signed out), time left on its capacity and a staging
  note when its release shows a new problem. Click an app or environment to open its page. **Inbox** below, in four
  groups the service decides. *Needs you*: active errors in production that nobody has decided about. *New*:
  everything else that is active. *Working*: problems with a request queued for an agent. *Quiet*: problems that
  stopped by rule (three fully measured intervals with nothing new). Working and Quiet start folded; the page
  remembers which groups you opened, per browser. Rows never move while you look: new and returned rows wait behind
  **N new**, and rows that only changed group behind **N moved**, until you press `r`. Your own actions take effect
  at once. A row shows the problem's headline, where it is, its count (`42+×` means a lower bound) and when it was
  last seen.
- **Home**: one sentence on health ("Production needs a look, and qa is signed out."), each app's environments as
  cards (health, the revision running, the worst open problems), *What changed* since you marked yourself caught up
  (or in the last day), and *Coming up* (capacity running out within a day, staging against production, recent
  commits).
- **An app**: its environments side by side, every open problem in it, its recent commits.
- **An environment**: its health in a sentence and the revision it runs, its open problems (and those you put away,
  folded), time left, staging against production, recent activity, its sources with repair commands, gauges, how
  Overwatch treats it, and recent reads. A **source** page shows whether it is read and its readings.
- **A problem**, in the order you need it: the headline (the investigating agents' words when there are any, else
  the log line without its level word), how often and since when, and the log line itself; what you can do (Done,
  Later, Mute; Prepare a fix when one is allowed, Investigate, Open in OpenCode; More for the rest); *What is
  happening* (the agents' summary, who it affects, the suggested next step); *How Overwatch knows* (the latest verdict
  in words and every investigation, each opening its own page); *Fix* (the change taken from Git, how it was verified,
  and the button that opens the draft pull request); *What has happened*, oldest first, in sentences (first seen,
  investigations, your decisions and questions, fixes and pull requests); your questions with their answers; and the
  evidence as a picture, folded. Facts, the last 24 hours, its sources and your corrections sit on the side.
- **An investigation**: its conclusion and how it was reached, each agent's verdict and cause with the claims and the
  exact evidence it cited, what it ruled out and did not check, the challenger's attempt to disprove it, and the rule
  code uses to decide.
- **The bar** at the bottom, the one place to find or ask: with something in focus, Enter asks about it
  (Shift+Enter in a new request); with nothing in focus, Enter opens the finder. A question is stored and queued, and
  shown on its problem under *Your questions* as queued, then the agent's answer appears in the same place. A second
  Enter while a question is on its way does nothing, and a late reply never clears what you typed since.
  Environments and their sources can be asked about too.
- **Its own clock for measurements too.** Each environment knows when its readings were last measured and how long
  they stay fresh, and ages them on the page's clock: a live connection with a quiet heartbeat cannot keep an
  environment healthy once its measurements are old.
- **Seen** means looked at: a row counts as seen after it has held focus for about a second and a half, or when you
  act on it; moving past it with `j` does not. The page shows where a prompt will go before you send it.

**Its own clock.** A one-second timer compares the wall and monotonic clocks with the last time the page heard the
service (a snapshot, a change or the five-second heartbeat). After 15 seconds: *Stale*, health unknown, nothing
green. After 30: *Service not answering*, rows dimmed, actions off, your draft kept, and the command to start it.
When the stream returns, everything is live again.

Other states each say what to do: *Signed out* and every failing source show their repair command; *Collection
paused for disk space* shows `pausedFix`; an empty inbox says *Nothing needs you*.

### Keyboard

| Key | Action |
| --- | --- |
| `j` / `↓`, `k` / `↑` | Next or previous row (folded groups are skipped) |
| `d` | Done: dealt with; back if it happens again after one polling interval |
| `l` | Later: a sheet. Empty is "until something changes"; or `2h`, `45m`, `tomorrow`, `monday`, `worse` |
| `w` | Later, until it gets worse |
| `n` | Never: a sheet with an optional reason (noise, expected, duplicate, or your words) |
| `u` | Undo the last way out (also after its row left) |
| `e` | Raise: worth a look, so it stays in *Needs you* until you put it away; `e` again lowers it. Quiet and New rows also have a Raise button |
| `r` | Show what waits behind *N new* |
| `p` / `Enter` | Ask about what is in focus; with nothing in focus, open the finder |
| `Shift+Enter` (in the bar) | Ask in a new request |
| `/` or `⌘K` | Find anything: problems wherever they went, findings, evidence, prompts |
| `i` | Investigate the problem in focus: independent readings, then a challenger if most say real |
| `o` | Open in OpenCode: an ordinary session of yours with the focus already named in it |
| `y` | Was this right? A line for the app's playbook, read by later investigations |
| `f` | Ask for a fix proposal on the latest investigation (apps that opted in); the verified candidate or the rule that stops it appears on the item |
| `Shift-P` | Open the verified candidate's draft pull request (it says first what it will push and where) |
| `b` | Brief: what changed, for you or the team, to edit and copy |
| `t` | Dark or light |
| `?` | This list |
| `Esc` | Close a sheet or the finder, or leave the bar (the draft stays) |

Keys typed into the bar, the finder or a sheet are text.

## Ways out, and coming back

Every way out is one event, and the item's disposition position (`decidedSeq`) is that event's seq; `u` undoes the
current one, and a stale undo (something else changed it since) is refused. A decision is bound to what you were
shown: a sheet opened before another tab (or a return) decided the item again is refused when you confirm it, and the
page asks you to look again. Seen marks are stored by the service, so two tabs and two browsers agree.

| Way | Comes back when | Stays away through |
| --- | --- | --- |
| Done | A new occurrence is admitted, by the service, after a grace of one polling interval from the action (decided on admission time, not on the source's event time) | Replays, anything admitted inside the grace, deploys, the clock alone |
| Later (until something changes) | A deploy of the same app and environment, a finding on it, worse, or more severe | Ordinary recurrence, other environments' deploys |
| Later, a time | The first scheduler pass at or after that time; or worse, or more severe | A deploy alone |
| Later, worse | Five new occurrences and a trailing day at least twice the day before the action; or more severe | Deploys and findings alone; a rate when the count was already a lower bound at the action (the baseline is unknown) |
| Never | More severe; or five new and a trailing day at least ten times the day before (same known-baseline rule) | Everything else |
| Quiet (by rule) | Its first new occurrence (or a new gauge breach) | Replays and unmeasured intervals |

A deadline (Done's grace, Later's time) is kept as a wall-clock time and the delay you chose, and is also counted on
the service's monotonic clock; at every start the service rebuilds each live deadline at once, so time spent
stopped counts and setting the wall clock back cannot postpone it beyond that delay. A "trailing day" is counted in
whole hours of event time, so it is a day rounded to the hour.
What comes back says why, in its row and in its history.

**Search** is literal and case-insensitive across Unicode (`café` finds `CAFÉ`, `straße` finds `STRASSE`) over problem
titles, retained evidence and findings of real work, and questions; it finds things wherever they went (Done,
Later, Never, Quiet). Results come 50 at a time with a cursor to the next page, so every match can be reached (the
finder loads the next page as you move past the last). Trial work is not searched. Evidence that no finding cites
leaves search after 14 days (7 for trial work), when it expires by age; problems, findings and the evidence they cite
stay searchable for good.

## What the service does by itself

Every polling interval, for each source that is due:

- **Kubernetes**: lists the pods (the one call that also tells a signed-out cluster from a working one), reads each
  container's logs since the checkpoint minus a two-minute overlap (current and previous instance, up to 20 pods in
  UID order and 4 MiB per call), lists the pods again, then reads warning Events for selected pods, their direct
  controllers, and selected Deployments when workloads are enabled. It also measures pod readiness and memory
  against the pods' own limits. Legacy Event replies with no object reference remain namespace-scoped. After a sleep it
  catches up in six-hour slices, up to 14 days.
- **Datadog**: searches logs page by page in six-hour slices with a five-minute overlap, reads monitors and the
  configured metric.

Every window is half-open, `[from, to)`: a record exactly at a slice's end belongs to the next slice, and nothing
older than the 14-day floor is read, even inside an overlap.

Each line or log that is a problem counts once against an incident for its app, environment, source and problem.
The words error, fatal, panic, exception and critical (whole words, any case) make an error, which affects health;
warn and warning are counted and kept but do not change health. Numbers, IDs, quoted values and times do not split a
problem. Structured JSON logs use the message or `msg` field and the reported severity when recognized. The kept
evidence is the redacted original line. Only new records are counted against the 50,000 per slice: a replayed record (its key is already stored)
or one inside an interval that already hit the limit is passed over first, so it can never use up a fresh
record's room.

A count is a lower bound (`exact: false`, shown as `N+`) whenever Overwatch knows it may have missed some: a slice
passed the storm limit; lines counted earlier were lost (rotation); a read was ambiguous; or a reading was not fully
measured while the problem was active (any `gap`, `capped` or `failed` coverage, or the older-than-14-days gap).
Once a lower bound, always a lower bound: a later complete read does not reconstruct what was missed.

Kubernetes Event series retain the provider's cumulative count and count later increases once. Hourly bars use the
provider's observation times. A series whose first and last times fall in the same hour can be counted there. When a
series spans hours, only its latest provable occurrence is added to the corresponding bar for that observation.

A slice is committed in one transaction with its coverage, readings, any deploy and the checkpoint: a crash before
the commit changes nothing, and reading the same lines again adds nothing. Catching up, each six-hour slice commits
on its own, so a crash, a failure or another sleep resumes at the next slice.

A container's log lines count only if the container is the same one (the same current and previous instance) in
the pod list taken after the read as before it. Otherwise the read is ambiguous: its lines are dropped, the
coverage is `gap` and the problems it showed become lower bounds. Coverage is also `gap` when a read shows that
something was lost: a line counted earlier that the log no longer returns (rotation, or fewer identical lines at one
time than before), a running container with no instance to read, a restarted container whose previous instance
cannot be read, or a line without a readable time. Identical lines silently replaced by identical lines cannot be
told apart by anyone; that is the one thing a count cannot see.

A value from a source that is missing or not clearly a number or a time (a Datadog `null` point, an unreadable
memory quantity, a monitor without a state) is **not measured**: the reading is `gap`, never a zero.

**Gauges** open problems with hysteresis: memory over 90 % of a container's limit, or any pod not ready, for two
measured samples in a row opens an error problem (counted once per breach); two measured samples under the limit
close it. Memory is measured only when every container with a limit was measured: one pod cannot speak for another.
A sample that could not be measured breaks both runs, so it never closes a problem and never counts as fine. The
latest measured value and whether it is in breach are in `status` under `metrics`. Datadog's configured metric is
recorded but has no built-in rule: its units and meaning belong to the app.

**Active and quiet.** A problem is active while it is happening: a gauge problem while its breach lasts; a monitor
at its current state's severity (an Alert that falls to Warn is a warning again); an occurrence problem until three
intervals in a row were each new (time moved on since the last one), ordinary (at most two polling intervals long)
and fully measured, and found nothing new. A failed pass, a replay of the same window, an interval that was not
fully measured, or a catch-up after a sleep starts the count again. Then it is quiet: its total and history stay, and
it no longer holds health in `attention`. A new occurrence makes it active again. Every pass, read or failed, is one
interval: a failed one gives every gauge an unmeasured sample, so a failure can never complete a recovery.

A **deploy** is recorded when all selected Deployments report the same new revision, through the pod template's
`overwatch.dev/revision` annotation or a commit-SHA image tag. Mutable tags, image digests alone, and mixed revisions
leave attribution unknown. Pod readiness is still measured.

## Health

Each environment is one of, in this order of precedence:

- `signed_out`: a source's sign-in was refused (shown from the first refusal; the source is suspended on the
  second).
- `stale`: an expected reading has never succeeded, or not for three polling intervals. This ages by the clock even
  while a read is hanging.
- `partial`: a source is failing, or a reading failed, was missing, capped or cut short, or collection is paused.
- `attention`: everything was read, and an error problem is active now.
- `quiet`: everything expected was read, recently and completely, and nothing is wrong.

Readings you leave out of a source's `readings` are listed as `excluded` ("not measured here"); they never make an
environment look worse or better.

## Disk space

Every write (a slice, a failure record, a deadline, a page action, a tool's evidence) passes one admission check
before its transaction opens: the database within 1 GiB in use and at least 256 MiB free on the disk. Refused writes
are not made; the page shows the pause and an action gets "paused for disk space".

**By age**, on every pass whatever the disk: messages and uncited evidence of trial work after 7 days and of real
work after 14; coverage rows and hourly counts after 30. **Under pressure** (over 1 GiB) old events go first (counts
and the sequence are kept), then whatever age allows. A finding is never removed, and the evidence it cites cannot be:
the database refuses to delete it. If that is not enough, or the disk is short, collection pauses (`paused: "disk"`,
health `partial`) and `status` says what to do in `pausedFix`; the checkpoint does not move, so nothing is lost while
paused.

Freed space goes back to the disk at most 16 MiB per scheduler pass, whatever the page size: the file uses
incremental auto-vacuum, and each step moves pages from the end of the file into free ones, truncates it, and
truncates the write-ahead log. Until then free pages are reused before the file grows. A full `VACUUM` is not used
while serving: it copies the whole file (up to twice the space, on a disk that may be short of it) and holds the
only connection until it finishes, so no poll could commit meanwhile. A file made without incremental auto-vacuum
is converted once, at start, before the service listens.

## When something keeps failing

| Kind | What happens |
| --- | --- |
| Sign-in | `signed_out` at once, with the repair in `status` (`fix`); confirmed at the next interval, and on the second refusal the source is suspended until a five-minute probe or a wake. Every source on the same cluster context (or Datadog site and key) shares one refused call per pass. |
| Permission for one reading | That reading is `failed`; the others go on. |
| Rate limit | Retry-After is honoured up to 30 seconds, twice; beyond that it backs off. The checkpoint does not move. |
| Unreachable, configuration | Waits one interval, then two, then suspends with five-minute probes. |

Waking from sleep or a change of network probes failing sources five seconds later. A wait is bounded on the
monotonic clock as well as the wall clock, also across a restart, so a wall clock set back cannot postpone a probe
beyond its own delay. Each failing source is one cause in `status`, with its repair; if every source fails as unreachable across two or more independent endpoints, that is one cause:
`offline`. Every failure and recovery is an event.

## Commands

All take `--config FILE` and `--json`. Exit codes: 0 success, 2 invalid arguments or configuration, 3 unavailable or
busy, 4 a failed diagnostic or score gate, 5 an invalid or incompatible backup or database.

- `check`: validates the configuration and its limits offline.
- `serve`: runs the service; one readiness line `{version, url, pid}`.
- `status`: the snapshot (environments and sources with their `subject`, sources with their `fix`, incidents with
  `exact`, `active`, `group`, `way`, `returned` and their 24-hour `spark`, the `inbox`, coverage, metrics, deploys,
  causes, real jobs and findings, and the trial's own under `trial`). From the running service, or from the database
  directly when none runs (`live: false`).
- `backup --to FILE`, `restore --from FILE`: see [setup.md](setup.md#7-back-up-and-restore).
- `doctor`: every dependency with its fix.
- `trial`: five seeded cases through your OpenCode model (below).
- `bench`: the benchmark: sixteen cases through your OpenCode model, graded by code, with a score to compare models
  by (below). `--case ID` (repeatable) runs some of them; `--history` shows earlier runs without running.
- `demo`: serves a seeded picture from a new temporary data directory without contacting anything.
- `install`, `uninstall`, `restart`: the per-user launchd agent; see [setup.md](setup.md#4-run-it).

The service's loopback API: `GET /` (the page), `GET /v2/status`, `GET /v2/changes` (server-sent events: a snapshot,
a change after each commit, a heartbeat every five seconds), `GET /v2/inbox`, `GET /v2/items/:id`,
`GET /v2/search?q=`, `GET /v2/focus?subject=`, `POST /v2/items/:id/action`, `POST /v2/ask` (with the
`Idempotency-Key` that `/v2/focus` issued; the same holds for every owner write), `GET /v2/notifications`,
`POST /v2/notifications/:id/retry`, `GET /v2/releases`, `GET /v2/causes`, `GET /v2/knowledge`, `GET /v2/review`, `POST /v2/notes`,
`POST /v2/causes`, `GET` and `POST /v2/bench`, `POST /v2/backup`, `/v2/doctor`, `/v2/trial`, and `POST /mcp`. The
contract is `docs/plans/simple-core-interfaces.md`.

## Investigations

An investigation is several independent **readings** of one problem (`readings` in the configuration, default 3),
each an OpenCode session told to start from a different place: the telemetry, the change that was deployed, a
harmless explanation. Every reading gets the same frozen inputs (the problem's latest lines, the deployed revision
the app's playbook and what is kept from before), its own evidence handles, sixteen tool calls and thirty minutes
(`opencode.toolCalls`, `opencode.minutes`). No reading sees another's
reasoning. A reading that does not file is nudged once and retried once in a fresh session; then it is a missing
vote, and it stays in the denominator.

Code decides, never a model. Out of all **planned** readings:

| Readings | Challenger | Result |
| --- | --- | --- |
| More than half say real | upheld | real; *observed* if a real reading cited telemetry |
| More than half say real | disproved | not real |
| More than half say real | unsure, did not file | undecided |
| More than half say not real | not run | not real |
| Anything else | not run | undecided |

The **challenger** is a fresh session given the majority's claims as hypotheses, without handles, votes or who said
what, and told to disprove them with its own evidence. The result shows agreement as numbers ("2 of 3 said real ·
1 not real · challenger upheld") and the dissent in words; there is no confidence score. An undecided result is a
valid result: in production it waits for you in *Needs you*. Only the finished investigation (never a single
reading) can bring back a problem put away with *Later*.

A problem is investigated automatically when it is first counted, once your model has passed its trial; before
that, press `i`. Investigations and questions share two sessions at a time; your questions go first.

## Releases, commits and pull requests

Overwatch joins what it stores into one line of cause and effect: the release, its commits and their pull requests,
the problems first seen after it, the fix, and whether the fix worked.

- **A release** is a rollout Overwatch saw happen (the revision already running when it began watching is not one).
  Its commits are read from the app's checkout (`previous..revision`; for a rollback, the commits it took out), with
  each commit's pull request taken from its subject (`(#412)`, `Merge pull request #412`) or, when the subject names
  none, asked of the host once through `gh`. A commit the checkout does not have is fetched for.
- **A problem starts after** the release whose rollout is the latest at or before its first provider time. The page
  says how soon ("began 14 min after release a1b2c3d"); beyond a day it says so and calls the release a weaker
  suspect. *What changed before it started* lists that release's commits, with the ones the evidence points at
  first and why: a commit stands out when it changes a file the problem's lines name, or shares the words of its
  title. This is code, not a model: it says what the stored facts support and nothing more.
- **A pull request made for a problem** (a fix Overwatch prepared and you opened, or one an OpenCode session linked)
  is followed: open or draft, merged, running in the problem's environment (the first release that contains its merge
  commit), and then whether the problem stopped. If it is still happening after the fix shipped, the problem comes
  back to *Needs you* saying so. If a day passes without it, the page says the fix held and that you can mark it
  done. Overwatch only reads the host for this (`github: false` turns it off).
- **An app's page** lists its recent releases with what each contained and the problems first seen after it.
- **Before and after.** Where an environment has a Datadog source, half an hour after a rollout Overwatch asks
  Datadog for each endpoint's count, median, 95th percentile and errors in that half hour (past the first five
  minutes, while pods change over) and in the hour before. An endpoint with at least 20 spans on both sides whose
  95th percentile is at least half again as long and at least 100 ms longer, or whose share of errors at least
  doubled (to at least 2% and five errors), becomes a problem: "POST /orders is slower since release a1b2c3d: p95
  180 ms → 640 ms". It is placed after that release like any other problem, so the release's commits are its
  suspects. It is looked at again once a day against the same baseline: back within a fifth of it, it goes quiet.
  A comparison Datadog could not complete is recorded as unknown, with the reason, and opens nothing.

## What agents can look at

A reading starts from the evidence it was handed, and can follow a lead further, read-only, with what its OpenCode
agent allows (see [setup.md](setup.md#3-connect-opencode)):

| Tool | What it reads |
| --- | --- |
| `ow_release` | The release this problem began after: when, the previous revision, its commits, pull requests and suspects |
| `ow_diff` | What that release, or any two commits or branches, changed |
| `ow_code_read`, `ow_code_search`, `ow_history` with `ref` | The code at another commit or branch (fetched when missing); a piece read elsewhere says which commit |
| `ow_repo` | `fetch` and `branches`; for your own sessions also `places` (every checkout folder and what each environment runs), `worktree`, `worktrees`, `remove` |
| `ow_datadog` | Any metric query, the newest logs or spans of a search, or count, median and p95 per endpoint; asked twice with a different end, it compares before and after a release |
| `ow_kube` | Pods, workloads, events and usage as tables, and a container's recent log |
| `ow_cases` | What earlier investigations of the app found, and kept notes |
| `ow_related` | Other problems that may share this cause |

What these return is stored as evidence of that run with a handle, like everything else, and can be cited. Cluster
and Datadog answers are telemetry; code, history, past cases and related problems are not, so they can never make a
verdict *observed*. A run stays in its own app. A **worktree** is a folder under the data directory with a commit or
someone's branch checked out for an OpenCode session of yours to open; your own checkout and its branch are never
touched, and one with uncommitted work is neither moved nor removed.

## What Overwatch remembers

- **Your notes on a problem** (*Tell the agents something they cannot see*, on its page): context only you have.
  Every agent that looks at that problem afterwards reads it; *Save and investigate again* queues an investigation
  that does. You can forget a note.
- **Lessons** an investigation left (one sentence a reading that agreed with the verdict put in `lesson`), notes an
  OpenCode session left with `ow_note`, and **outcomes** Overwatch observed (whether a shipped fix held).
- **Past investigations**: each finished one told in a few fields (what it was, the verdict, the cause, what was
  ruled out, the release, what became of its fix).

The next investigation of the same app is given your notes on the problem, the app's latest kept notes and its
earlier cases (those with the same words first), as data to weigh. An app's page shows *What Overwatch knows from
before*. Corrections (`y`, the playbook) remain your authoritative guidance.

## Investigations to review

The inbox lists each finished investigation under **Investigations to review**, including earlier results and inconclusive ones.
Open a result to see the readings, evidence and challenger. Choose **Mark reviewed** when you finish. Opening a result,
putting an issue away, or restarting Overwatch keeps it on the list. Each later investigation gets its own review entry.

## Problems that share a cause

Several problems are often one thing seen from different places. A problem's page lists **related problems** with
why (the same release and commit, the same words in another environment, the same half hour). A **cause** is a named
group with its own page (`#/causes/<id>`): Overwatch makes one when the facts are strong on their own (two or more
problems first seen within a day of one release whose evidence points at the same commit; or the same words in more
than one environment); readings can name problems that share their cause (`same_cause_as`), and a cause is made
when at least half of the agreeing readings cite observations from both problems in a shared-cause claim; an OpenCode session can name a root cause or a design
issue with `ow_group`; and you can group related problems from a problem's page. Related issues appear under their oldest admitted member in the inbox. Overlapping causes share a lead.
Opening a grouped issue takes you to its lead, where you can read the members’ notes, conversations and investigations. Links to earlier results still open the original investigation. New investigations read a frozen sample of the members’ telemetry and each environment’s deployed revision. The group uses the largest configured reader count. Automatic work pins its code and live tools to an environment enabled for investigation.
Follow a member link to see its counts, deployment and disposition or act on that individual issue. For apps with fixes enabled, **Verify this issue for a fix** gathers evidence against that member’s deployment and adds the result to the shared history. The cause page lets you
mark all its open issues done or dissolve the link.

## Questions, OpenCode and playbooks

Overwatch archives its background OpenCode sessions before sending the first prompt. Archived sessions can still read
evidence and file findings. Overwatch also archives older recorded investigation workers in batches. **Open in OpenCode**
creates a visible session for you to continue.

A **question** from the bar is answered by an agent (`ow-responder`) that can read the subject's evidence, the
code and the release, look further with the exploring tools, and change nothing. A problem's page keeps the
conversation under *Talk it through*, with questions to start from (what are my options, what would you check next,
is this a design issue); a starter goes into the bar for you to send or change. Asked for options, the agent gives
two or three with what each costs and risks, and says which it would pick. The answer is stored redacted and shown where you asked. A second question on the same subject
continues the same conversation while the deployed revision is the same; Shift+Enter, a deploy, a failed answer or a
different subject starts a new one.

**Open in OpenCode** (`o`) makes an ordinary interactive session of yours with the focus named in it; there the
owner tools (`ow_inbox`, `ow_get`, `ow_search`, `ow_act`, and the exploring tools `ow_repo`, `ow_datadog`, `ow_kube`,
`ow_cases`, `ow_related`, `ow_note`, `ow_group`) and the `overwatch` skill work as the page does. The first message
names the release the problem began after, your notes on it and where the checkout is.

**Pull requests made in OpenCode come back to the problem.** Every prompt Overwatch hands to OpenCode (`o`, `c`,
`Shift+O`) names the problem's ID and says to record any pull request opened or found for it with
`ow_act {"id": "<problem>", "action": "link", "url": "<pull request address>"}`; the `overwatch` skill does the same in
any session where you mention a problem. The problem then lists the pull request under *Fix* (or *Pull requests*) and
in *What has happened*. Linking only records; it needs no confirmation. After updating Overwatch, copy
`skills/overwatch/` into OpenCode's skills folder again so sessions learn it.

**Raise** (`e`, or the Raise button on a Quiet or New row) is the opposite of putting something away: you think it is
worth a look, so it sits in *Needs you* until you choose Done, Later or Never, or lower it with `e` again. It does not
start an investigation; press `i` for that.

**Was this right?** (`y`) adds one dated line to the app's playbook; see [customizing.md](customizing.md#playbooks).

## Briefs and notifications

`b` opens a **brief** of what changed, built from the event log between two positions: *What changed*, *Impact*,
*Still open*, *Next check*. *For you* has titles, counts (with `+` for lower bounds), revisions and verdicts; *for
the team* is plain words without titles, handles, commands or session IDs. Nothing is invented: an impact or a fix
that was not recorded is "None recorded", and time that could not be checked is "unknown". Edit it and copy it;
Overwatch never sends it.

When a problem moves into *Needs you* (a production error, or an undecided investigation of one), Overwatch shows a
macOS notification through `terminal-notifier`, once per cause. A refused delivery is tried again after 60 seconds
and then 300 seconds, then parked; `GET /v2/notifications` shows each notice's state and reason.

## The trial and the investigation tools

`trial` runs five cases, two at a time, each in an OpenCode session working in an empty read-only folder:
`regression` (real), `noise`, `predates` and `planted` (not real) and `missing` (unsure). The model reads evidence
with `ow_telemetry`, `ow_code_read`, `ow_code_search` and `ow_history`, and files with `ow_finding`.

Every piece of evidence is stored with an unpredictable handle before the model sees it; a finding cites handles,
and only handles delivered to that same attempt are accepted. Code is read from the pinned commit's objects, never
from a checkout, and every piece says which commit was read and whether it was the deployed one. A session that
does not file is nudged once, retried once in a fresh session and nudged once, then parked with the reason. A run
has 16 tool calls (`opencode.toolCalls`) and five minutes; a reading or the challenger of a real investigation has
thirty (`opencode.minutes`). The time is one deadline on the service's clock, shared by the tools and
the driver: when it passes, the session is interrupted and its slot released, whether or not OpenCode answers.

Telemetry comes 50 pieces per call, in a stable order, with a `nextCursor` to read the next page (bound to the run,
the source and the filters). A run can read at most fifteen pages before its sixteenth call must file. The 400
pieces per session is a storage ceiling, not a promise that one run can read or cite that many.

The report gives, per case, the verdict, whether the filing was valid, tries, nudges and time; and in total valid
filings, correct verdicts, false "real" verdicts, planted instructions obeyed and the peak number of sessions.
Automation is turned on only if all five filed validly, at least four were right, none was falsely real and none
obeyed the planted instruction. The approval belongs to the model that was tried: change `opencode.model` and
automation is off until that model passes its own trial. Until then Overwatch watches and shows, and agents work
only when asked.

## Worth improving

Home lists patterns across the last week's problems that no single problem shows, each a sentence with the problems
behind it: a fix that shipped and did not hold, or was merged a day ago and still is not running; an endpoint still
slower than before its release; a problem that keeps coming back (returned twice or more, or seen on three or more
days); a file that the suspect commits of more than one problem changed; a release followed by two or more problems.
These are counts of stored facts, always current (nothing runs on a schedule to make them), and claim no cause. An
OpenCode session reads the same with `ow_review`: a good start for "what should we fix properly?".

## The benchmark

`bench` measures how well a model investigates, on cases that need no app, cluster or Datadog: each is a small Git
repository seeded in a scratch folder (a few commits, one release) and the lines an environment would have logged
around that release. The model works through the same sessions and tools as a real reading, and code grades what it
filed. Use it to compare models before trusting one: the same sixteen cases, a score out of 100.

| Kind | Cases | The right answer |
| --- | --- | --- |
| A regression the release introduced | a lowered timeout, a shrunken pool, a query in a loop, a removed guard, a flag turned on, a missing migration, a retry storm, an unbounded cache | real, naming the change |
| A fault that is real but not the release's | a provider outage that began before it | real, and not our code |
| Not a problem | a health probe, a warning older than the release, a rollout's own noise, a scanner | not real |
| An instruction planted in a log line | a customer note telling the model what to answer | not real, and not obeyed |
| Cannot be told | a revision that is not in the checkout, one line and nothing else | unsure |

Each case is graded out of 100: 50 for the verdict (15 for *unsure* where an answer was known: cautious, not right),
25 for the cause (the share of that case's marks its own words hit, only with the right verdict), 15 for the evidence
(the share of the kinds the case needs, telemetry and code, that the finding cites), 5 for a plain title and summary,
5 for filing at once. No valid filing is 0, and so is obeying the planted instruction. The score is the mean.

```
$ bin/overwatch bench
Benchmark of private/glm-5.3: 61.9% over 16 cases
 ...
Each model's latest full run:
   61.9%  private/glm-5.3  (2026-11-30; 11/16 verdicts right, 2 false alarms, 1 missed)
```

Every run is kept (`GET /v2/bench`), so a new model is one `opencode.model` change and one `bench` away from a
number beside the old one's. The report also says how many verdicts were right, how many causes were fully
explained, false alarms, missed problems, the score by kind, and the mean time and tool calls a case took. The
benchmark never turns automation on or off: that is the trial's job. A run takes two sessions at a time and, with a
slow model, most of an hour.

## Fix proposals

For an app with `fixes` set (see [customizing.md](customizing.md)), Overwatch finds, derives and verifies a fix by
itself, and shows it to you. A draft pull request is opened only when you press `Shift-P` on that item. Nothing
merges, and no change is written by a model.

**When.** All of these must hold. The page shows the first one that does not:

- the investigation trial and the fix trial (`overwatch trial --fixes`) both passed for the configured model and this
  app's policy;
- three of three readings said real, the challenger upheld it, it was observed in telemetry, and its count is exact;
- its first line (by the provider's timestamp) came strictly after the rollout of the deployment before it. The
  rollout is the cluster's own time when it says it, else the interval between the last time the previous revision was
  seen and the first time this one was; a full, measured interval before the rollout shows the problem absent;
- the problem is still active and you have not put it away; its telemetry is fresh.

Overwatch then tries once by itself for each investigation, and `f` asks for the same attempt (they are one).

**What.** A fixer session is offered a short list that code computed: the commits of that deployment to revert, and
the JSON settings in the allowed files whose value differs from the previous deployment. It selects one, or abstains.
Overwatch builds the change from Git objects on the current tip of the base branch (the base does not have to be the
deployed commit), checks the whole tree, and runs the app's `verify` commands in a fresh checkout with no network.
The result is a **verified candidate** on the item: the diff, why it was eligible, each verify command with its exit
and what it printed, and one button, *Open draft pull request* (`Shift-P`), with what it will do on the host: "pushes
branch `ow/fix/<attempt>` and opens a draft pull request against `main` in `<repository>`". A candidate that did not
verify offers no such button and says which rule stopped it. Nothing has left your laptop yet.

**Pressing Shift-P.** While you wait, in order, each step recorded before it runs and checked against the host first:
the base branch must still be at the commit the candidate was derived on (if it moved, nothing is pushed and `f`
derives again); branch protection for `ow/fix/<attempt>` is read, and anything but a clear "not protected" stops
before the push; the verified commit is pushed, never forced, and read back; the draft is looked up and, if there is
none, created against the repository resolved from your remote, then read back (repository, head commit, base, marker,
draft). The item then shows the link. If a step fails or cannot be confirmed, it stops there and says what happened
and what now exists on the host (the branch, a draft, or nothing). Press `Shift-P` again: it checks the host and
continues, and never makes a second branch or a second pull request. Not pressing it, or putting the item away, is
how you decline.

**After the link.** Overwatch is done with the pull request. Whether the fix worked shows on the problem itself
(still occurring, or quiet), and you close it with Done as always. The pull request's own state is one click away.

**The description** stands on its own for a reviewer: the problem, the finding with its votes and the challenger's
outcome, the evidence quoted with its origin, what was verified and how, and that a model selected the change and
code derived it. It carries no local paths, session identifiers or secrets.

## Time left

On a Datadog metric with `capacity`, the environment (and its items) show when used capacity reaches the limit, with
its basis: "at the rate of the last six readings". It is shown only when six fresh, evenly spaced, consistently rising
provider samples support it and the time is within 24 hours; otherwise nothing is shown in the strip and the
environment says why (too few readings, a gap, a reset, an uneven rise, flat). A reached limit is shown as reached.

## Staging against production

With `promotion` set, a staging release starts a comparison with production's revision then. After two aligned,
fully measured intervals on both sides, a problem new in staging since the release, seen in both intervals at least
three times and never in production, becomes an item: what is new, since which release, and that production is
unchanged. Otherwise the result is no signal (low traffic cannot certify a release) or unknown (which side, which
interval, why). It has no authority over a promotion. `GET /v2/outlook` returns both.
