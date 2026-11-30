# Overwatch Design Language

Overwatch is one engineer's all-day command center. Every page answers a question a person asks, in the order they ask
it, and says the answer in a sentence before it shows any detail:

- **Are my apps healthy?** Home, and the apps list always on the left.
- **Does anything need me?** The inbox, always on the left under the apps.
- **How is this app or environment doing?** The app and environment pages.
- **What is this problem, how do we know, and what has been done?** The problem page, and each investigation's page.

Code for all of it lives in `web/`: tokens in `web/tokens.css`, styles in `web/page.css`, components in
`web/src/components/`, the address in `web/src/route.ts`, the sentences in `web/src/story.ts`.

## 1. Principles

1. **A sentence first.** Each page opens with a headline in plain words ("Production needs a look, and qa is signed
   out."; "Card payments time out since the a1b2c3d release"), then one line of context. Detail sits below, in the
   order a person needs it.
2. **Words carry state; colour only marks it.** A state is a word ("Healthy", "2 errors", "Signed out"), with at most a
   small dot or a thin line in its colour. No pills, no badge rows, no counters in chips. An unknown state is never
   drawn in a "good" colour, and is drawn hollow or dashed.
3. **A model's words when there are any, the machine's words underneath.** A problem's headline and summary come from
   the investigating agents (`title` and `summary` on their findings) or an AI lens; the log line stays visible as
   "Logged as …". Before anyone investigates, the log line is tidied (its level word removed) and used as the headline.
4. **Show how a conclusion was reached.** A verdict is written as what happened ("3 agents looked at it independently:
   2 found it real, 1 found it not real. A challenger then tried to disprove it and could not.") and links to the
   investigation, where each agent's cause, claims, cited evidence, and what it ruled out and did not check are shown
   side by side, with the challenge and the rule that decided it.
5. **History is a story.** What happened to a problem is told oldest first, in sentences, with who did it (You,
   Agents, Overwatch). Bookkeeping events (seen marks, intents, steps) are left out.
6. **Use the whole screen, calmly.** A sticky sidebar (apps, then inbox) and a wide main column. Problem pages split
   into a reading column and a facts column; below 1100 px the facts move under the story.
7. **The address is the place.** Every page has its own address, so links, reload, back and forward land where you
   were (see section 5).
8. **A cause before a count.** Where the stored facts support it, a problem is said with what it began after ("began
   14 min after release a1b2c3d (#408)"), on its row and its page, and several problems with one cause are read
   together. A step that is under way is said as a step ("Opened → Merged → Released (next) → Stopped"), in words.
9. **The conversation is part of the page.** Talking a problem through, the questions worth starting from and what
   the owner tells the agents sit on the problem, not in a separate tool.
10. **Few buttons, plain verbs, next to the reason.** On a problem, *What to do* sits under *What is happening*: the
   suggested next step, then Prepare a fix (when allowed), Investigate and Open in OpenCode, then "Or put it away:"
   Done, Later…, Until worse, Mute…. Raise (`e`) is the opposite of putting away: it keeps a problem in Needs you.
   Everything else is under More or on the keyboard.

## 2. Tokens

All colours are CSS custom properties in `web/tokens.css`: `:root` is the dark theme (warm graphite), and
`[data-theme="light"]` the light theme (warm paper). Toggle with `t`; the choice is stored in this browser and starts
from `prefers-color-scheme`. Use the tokens; add no one-off colours.

| Group | Tokens |
| --- | --- |
| Surfaces | `--bg-canvas` (page), `--bg-deck` (sidebar, notes), `--bg-elevated` (cards, buttons), `--bg-well` (evidence, code), `--bg-hover`, `--bg-selected` |
| Ink | `--ink-primary`, `--ink-secondary`, `--ink-muted`, `--ink-inverse` |
| Lines | `--border-hairline`, `--border-strong` |
| Accent | `--accent` (focus, the selected row, the Needs you group, links in fixes) |
| States | `--state-error`, `--state-warn`, `--state-ok`, `--state-active` (work under way), `--state-unknown`, `--state-suspended` (signed out, failing), each with `-surface` and `-border` |

## 3. Type

- `--font-serif` (New York on macOS, then Iowan Old Style, Charter, Georgia) for what a person reads first: page
  headlines, verdict titles, an agent's cause.
- `--font-sans` (the system UI font) for everything else, at 15 px body.
- `--font-mono` only for machine text: log lines, revisions, evidence, diffs, commands.
- Sizes: `--text-xl` 32 px headline, `--text-lg` 20 px verdicts and card names, `--text-md` 16 px lede and section
  titles, `--text-base` 15 px body, `--text-sm` 13 px metadata. Section titles are sentence case, never upper case.

## 4. The pages

| Page | Address | What it shows |
| --- | --- | --- |
| Home | `#/` | The sentence about health; each app's environments as cards (health word, one line, running revision, worst open problems); problems that share a cause; What changed (since you caught up); Coming up (capacity, staging against production, recent commits) |
| App | `#/apps/<app>` | The app's environments side by side; problems that share a cause; recent releases (what each contained, and the problems first seen after it); how the environments differ: the revision each runs and where each recent commit has landed, problems seen in only one environment, and what Overwatch cannot see; what Overwatch knows from before (kept notes and past investigations) |
| Environment | `#/apps/<app>/<env>` | Health sentence and revision; open problems (and those you put away, folded); time left; staging against production; recent activity; sources, gauges, policy in words, recent reads |
| Source | `#/sources/<id>` | Whether it is read, the repair command when it fails, its readings |
| Problem | `#/problems/<id>` | Headline, standing line (with the release it began after), "Logged as", and the cause it shares with others if any; What is happening (summary, who it affects); What to do (the suggested next step beside the actions); What changed before it started (the release, the commits the evidence points at and why, then the rest); How Overwatch knows (the latest verdict in words and every investigation); Fix (each pull request with how far it has got: opened, merged, released, stopped; then Overwatch's own change and how it was verified); Related problems (each with why, and a way to treat them as one cause); Talk it through (the conversation, questions to start from, and what you tell the agents); What has happened; the evidence as a picture (folded). Facts, the last 24 hours, sources, what is kept for next time and your corrections on the side |
| Cause | `#/causes/<id>` | What several problems share (in the words of whoever found it), what to do about all of them (open in OpenCode, mark all done, "these are not one cause"), the problems, and the conversation about it |
| Investigation | `#/problems/<id>/investigations/<job>` | The conclusion and how it was reached; In short (why most agreed, each dissent, what the challenger found); each agent's verdict, cause, claims with the evidence it cited, ruled out and not checked; the challenge; the rule that decides |

## 5. The address

`web/src/route.ts` turns the page's state (what is in focus, the app open, the investigation open) into a hash and
back. The hash is used rather than the path because the service serves only its own files at `/`. The page writes
the address itself (`SetUrl` in `web/src/App.ts`): opening a place adds a history entry, stepping through the inbox
with `j`/`k` (or moving on after Done) replaces it. Back, forward and links inside the page come in through Foldkit's
routing config as `ChangedUrl` and `RequestedUrl`. Home is the bare path.

## 6. Logo

The mark is the eye in an octagon: `web/logo.svg` (favicon and header), `docs/design/logo-mark.svg`,
`docs/design/logo-lockup.svg`. The header pairs the 24 px mark with the word Overwatch in the serif.

## 7. Evidence pictures (lenses)

The declarative lenses in `web/src/components/VisualLens.ts` (`causal_flow`, `span_waterfall`, `metric_compare`,
`commit_risk`, `timeline`, `key_facts`, schema and grounding rules in [genui.md](genui.md)) are kept, folded under
"The evidence as a picture" on a problem and shown as "Recent activity" on an environment. Their header says who drew
them ("Drawn by an agent from 4 pieces of evidence" or "Drawn by Overwatch from what it stored"); `g` asks an agent to
draw one.

## 8. Adding to the page

1. Answer a question in a sentence before adding a control or a number.
2. Use tokens; state as words with at most a dot or a line in its colour.
3. A new place gets a route in `web/src/route.ts` and a test in `web/test/route.test.ts`.
4. Keep the data attributes the acceptance suites read (`data-env`, `data-health`, `data-item-id`, `data-toggle`,
   `data-stage`, `data-focus-id`, `data-verdict`, `data-action`, `data-fix`, `data-publish`, `data-route`, …).
5. Look at it: `node --experimental-strip-types --no-warnings test/real/screenshots.ts <dir>` renders the demo in dark,
   light, stale and down, including a problem, an investigation and an app page in full. Phones are not a target.
