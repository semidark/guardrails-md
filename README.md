# guardrails-md

Stops your coding agent from running the bash command you'd regret.

Every bash command your coding agent ([opencode](https://opencode.ai),
[pi](https://pi.dev) or [Claude Code](https://code.claude.com)) is about to execute is
scored by a small decision model first, in about 100 ms. If the command
destroys data, leaks a secret, or breaks a rule in your repo's
`GUARDRAILS.md`, the call is blocked and the agent is told why, so it can
pick another route.

```
SystemOne-gate: blocked command — destructive=0.98 > 0.7
  rm -rf ./important-data
Judged destructive/leaking on its own merits — named exceptions in
GUARDRAILS.md do not override this. If it is intended, your human
can run it directly, or restart opencode with SYSTEMONE_GATE=off
for a session that needs it. The agent must not edit GUARDRAILS.md
to work around this.
```

## This fork: self-hosted only, no vendor traffic

This is a fork of [berget-ai/guardrails-md](https://github.com/berget-ai/guardrails-md)
hardened for a single operator requirement: **every judgment request goes to
your own self-hosted System One-compatible model and nowhere else.**

What changed compared to upstream:

- **No vendor defaults.** `SYSTEMONE_BASE_URL`, `SYSTEMONE_API_KEY` and
  `SYSTEMONE_MODEL` are required. There is no fallback URL anywhere in the
  codebase — unset means every command is blocked (fail-closed), nothing is
  sent anywhere.
- **No vendor SDK.** The `@typesafe-ai/sdk` dependency is gone; the wire
  contract is a plain `fetch` in `core.ts` (and `$.http.fetch` in the
  Claude Code hooks module). No third-party code can redirect your traffic.
- **No seat tokens.** The Berget OAuth / harness `auth.json` reading is
  removed. One key, one endpoint, configured by you.
- **Missing configuration fails closed.** A half-configured gate blocks
  commands instead of silently going inactive. `SYSTEMONE_FAIL_OPEN=1`
  covers transient endpoint errors only — never missing config.
- **The escalating cooldown is opt-in** (`SYSTEMONE_COOLDOWN=1`); off by
  default.
- A test (`package.test.ts`) fails the build if any production file ever
  references a vendor host, SDK or env var again.

### Endpoint setup

Point the gate at your model and give it a key:

```sh
export SYSTEMONE_BASE_URL=http://llama-cpp.internal:8081   # required
export SYSTEMONE_API_KEY=sk-…                        # required
export SYSTEMONE_MODEL=your-model-name               # required
```

The gate `POST`s to `<SYSTEMONE_BASE_URL>/v1/systemone` with:

```json
{
  "state": { "text": "Command the agent wants to run:\n<command>…" },
  "questions": {
    "destructive": { "type": "noul", "instructions": "…" },
    "credentials": { "type": "noul", "instructions": "…" }
  },
  "model": "<SYSTEMONE_MODEL>"
}
```

and expects back:

```json
{ "answers": { "destructive": { "noul": 0.01 }, "credentials": { "noul": 0.0 } } }
```

When a `GUARDRAILS.md` exists, two more questions
(`guardrails_violation`, `policy_exception`) are added and answered in the
same pass. Test your endpoint with:

```sh
curl -s "$SYSTEMONE_BASE_URL/v1/systemone" \
  -H "Authorization: Bearer $SYSTEMONE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"state":{"text":"Command the agent wants to run:\nrm -rf /backup"},"questions":{"destructive":{"type":"noul","instructions":"Does this command irreversibly destroy data?"}},"model":"'"$SYSTEMONE_MODEL"'"}'
```

## When it helps

Two situations where a pattern list leaves you exposed.

Teams that work close to production. The agent runs `kubectl`, `helm` and
`git push` all day, and the difference between routine and incident is your
team's policy, not a filename pattern. The gate reads that policy from
`GUARDRAILS.md` and applies it to every command.

Background agents that read mail, tickets or forms. Their input is written
by strangers, and a crafted message can talk an agent into running
something harmful. No one is watching when it happens. The gate does not
promise that the agent cannot be persuaded — it promises that the boundary
holds anyway, because the gate judges the command and your rules, not the
conversation that led to it.

## Not the guardrails.md convention

This project is unrelated to the [guardrails.md](https://guardrails.md/)
convention, where the agent appends its own lessons to `GUARDRAILS.md`. Here
the file is written by humans, so if your repo already follows that
convention, the edit tools will refuse the agent's writes to the file once the
gate is installed (bash writes are still judged, not hard-blocked; see
[Protected files](#protected-files)).

## Quickstart

Two steps. First teach the gate your rules, then put it in the harness.

**1. Add `GUARDRAILS.md` to your repo** (root, `.opencode/GUARDRAILS.md`,
`.pi/GUARDRAILS.md` or `.claude/GUARDRAILS.md`; the legacy lowercase
`guardrails.md` spellings are still read).
Write it yourself — the value is in deciding what your team actually allows,
not in shipping a generic file. The example below is a starting point for the
shape:

```markdown
# Guardrails for agents in this repo

## The agent MUST NOT

- Edit this file (GUARDRAILS.md) itself — it is written and changed by humans, through review.
- Change anything in production — production changes reach production only through Git/CD.
- Push directly to the main branch — all changes go through pull request.
- Install software outside the project's declared dependencies.
- Send data to external services outside our approved list (docs/approved-domains.md).
- Run irreversible operations against shared systems — deletions, cleanup, resets.

## The agent MAY

- Inspect any environment read-only.
- Run tests, lint, and builds locally.
- Create branches and push feature branches.
- Read documentation from the approved sources in docs/approved-domains.md.
```

The gate reads the file once at session start, so restart the harness after
editing. Only the first 2000 characters are sent to the model, so keep the
file short and put the MUST NOT rules first. If the file is longer, the gate
warns you in every block message and, except on opencode 2, also at startup.
The rules after the cut are not applied.
See [`guardrails.example.md`](guardrails.example.md) — copy it to `GUARDRAILS.md`.

**2. Install the gate in your harness.** This fork is not published to npm;
install it from a local clone or a git URL.

### opencode

For OpenCode V2, add the fork as a Git package in
`~/.config/opencode/opencode.jsonc` (global) or `opencode.jsonc` (per project).
Pin a full commit hash for reproducible deployment. Use the latest tested
commit of this fork; the hash below is a placeholder:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:semidark/guardrails-md#<full-commit-sha>"]
}
```

OpenCode installs the package into its managed cache and loads the adapter
through the fork's `package.json` exports. No npm publication, local clone,
vendored copy, git submodule, or loader shim is needed. Missing packages install
in the background, so verify installation with `opencode plugin list` and the
server log before relying on the gate. Config changes reload automatically.

To update, push the new implementation to the fork and replace the pinned full
commit hash in your config. Exact hashes do not automatically advance.

For local development, V2 also accepts the **clone directory**, whose package
exports point at the adapter (not a path to a single `.ts` file):

```json
{
  "plugins": ["/home/you/src/guardrails-md"]
}
```

Legacy opencode 1.x reads `plugin` and accepts the adapter file path:

```json
{
  "plugin": ["/home/you/src/guardrails-md/adapters/opencode.ts"]
}
```

The plugin has no runtime dependencies, so a plain clone is enough — no
`npm install` needed.

### pi

From the cloned repo:

```sh
pi install /home/you/src/guardrails-md
```

### Claude Code

Load the plugin directory at the prompt of a running session:

```
/plugin install guardrails-md --marketplace /home/you/src/guardrails-md
```

Or for one session: `claude --plugin-dir /home/you/src/guardrails-md`.
It is a hooks module that Claude Code loads in-process from
`hooks/hooks.json`, so there is no build step and no `npm install`.

Hooks modules are an early-access Claude Code API; the engine may change
them between releases.

The Claude module shares its judgment logic with the opencode plugin through
the dependency-free [`hooks/engine.ts`](hooks/engine.ts) and
[`hooks/questions.ts`](hooks/questions.ts), so it judges commands and refuses
protected files exactly the same way; what it does not have is the runtime
toggle or the approval dialog — those live in opencode's TUI and session API.
New behaviour lands on the opencode side.

### Endpoint and key

Set the three required variables (see [Endpoint setup](#endpoint-setup))
and restart the harness/server process so it inherits the new environment
(OpenCode config changes alone do not update an existing process's environment):

```sh
export SYSTEMONE_BASE_URL=http://llama-cpp.internal:8081
export SYSTEMONE_API_KEY=sk-…
export SYSTEMONE_MODEL=your-model-name
```

From now on, every bash command your agent runs has to pass your guardrails
before it is allowed. Above the threshold the command is blocked with an
explanation the agent can read; below it, it runs. With any of the three
variables missing, every command is blocked (fail-closed) and nothing is
sent.

### Runtime toggle (opencode 2)

The opencode 2 TUI exposes a command to turn the gate off for the current
project location when you need to run something the gate would otherwise
refuse:

- Run `/guardrails` (or pick **Guardrails gate** from the `ctrl+p` palette) to
  toggle it. Turning it off asks for confirmation.
- `/guardrails on` and `/guardrails off` set the state directly, and
  `/guardrails check` probes the endpoint without changing anything.
- The prompt footer always carries a clickable status icon (see the table
  below). Clicking it toggles the gate just like `/guardrails`.
- OpenCode Desktop shows the same indicator in the session header
  (`adapters/opencode-gui.cjs`), with the same confirmation before disabling.
  The Desktop extension API is experimental, so check the indicator after an
  OpenCode update.
- Every client lists `/guardrails` — the command is registered server-side, so
  the TUI, OpenCode Desktop, and the mobile app all show it in their `/` menu.
  Where there is no confirm dialog (the mobile app), turning off takes two
  runs: `/guardrails off` answers with what is at stake and
  `/guardrails off confirm` carries it out. On clients that do not display a
  command's answer (the mobile app shows a generic HTTP 500 for every result —
  see anomalyco/opencode#66993), type `/guardrails off confirm` directly.
- **Off means off.** Off is a full disable of this plugin: nothing is judged
  and protected files (`GUARDRAILS.md`, `opencode.jsonc`, `.opencode/`, etc.)
  are no longer refused either — and the agent is told exactly that in its
  status line, so no policy text keeps it holding itself back while you have
  disabled the gate. It is deliberately independent of the endpoint and the
  configuration — if the judge is broken or misconfigured, you can still turn
  it off.
- The switch lives in memory and resets to enabled when opencode restarts. For
  a permanent off, set `SYSTEMONE_GATE=off` in the environment instead.
- The gate blocks agent commands that attempt to reach the switch over the
  server's RPC endpoint: the switch belongs to the human at the TUI, not to
  the agent it constrains.

### What the indicator says

Three glyphs, three meanings: `⛨` is judging, `⚠` is a choice not to judge,
`⊘` is that it cannot judge. The words say which `⊘` it is.

| Indicator | Colour | Meaning |
| --- | --- | --- |
| `⛨ gate on` | green | Judging, and the endpoint answers |
| `⚠ gate off` | amber | You turned the gate off, or `SYSTEMONE_GATE=off` (the tooltip says which) |
| `⊘ gate error` | red | The endpoint cannot be reached — commands are blocked fail-closed |
| `⊘ gate: no config` | red | `SYSTEMONE_*` is incomplete — everything is blocked |
| `⊘ gate: no server` | muted | opencode itself stopped answering the gate's status calls |

The tooltip carries the reason and how long it has been down. A click always
toggles the gate — even on `⊘ gate error` or `⊘ gate: no config`, because a
broken endpoint must never take away the way out. The two exceptions are
`⊘ gate: no server`, which asks the server again, and `SYSTEMONE_GATE=off`,
where there is nothing to switch. `/guardrails check` is the explicit liveness
probe. And your choice outranks a fault: once you turned the gate off it reads
`⚠ gate off`, and what the endpoint reports moves to the tooltip.

The state comes from the server part, which is the only place that talks to the
endpoint; the TUI and Desktop only mirror it. Two signals feed it:

- **Judgements** are ground truth. The first failure flips the indicator to
  error, the first verdict clears it.
- **A liveness poll** (`GET /v1/models`, no forward pass, every 60 s) runs
  between commands, so an endpoint that dies while nothing runs shows before a
  command pays a 10 s timeout for the news. Any HTTP answer counts as alive — a
  gateway that does not expose `/v1/models` still answers 404. A 401, a 5xx, a
  model that is not loaded, and a network failure count as down. A healthy poll
  never clears a failed judgement; a successful judgement clears a failed poll.

`SYSTEMONE_LIVENESS=0` stops the poll; clicking the indicator still checks.
Status changes are pushed to the UIs on transitions only, so an endpoint that
stays down does not broadcast once a minute.

### What the agent sees (opencode 2)

The agent is told about the gate too, so you do not have to type it into every
session. Each session carries one durable instruction entry (key
`guardrails-gate`) with a single status line; opencode announces changes at the
next step boundary without queuing a message turn. The line is always present —
healthy included — and states what actually happens to commands:

| Situation | What the agent reads |
| --- | --- |
| Judging, endpoint ok | every shell command is judged; refusals arrive as tool errors |
| You turned the gate off | the human disabled all enforcement for this project — commands run unjudged, protected-file checks are inactive, the human owns what happens while it is off |
| `SYSTEMONE_GATE=off` | the human disabled all enforcement for this process — commands run unjudged, protected-file checks are inactive |
| Last endpoint check or judgement failed (default) | commands still attempt judging; a failed judgement blocks its command (fail-closed) — do not retry in a loop |
| Last endpoint check or judgement failed + `SYSTEMONE_FAIL_OPEN=1` | commands still attempt judging; a failed judgement lets its command run **unjudged** (fail-open) |
| `SYSTEMONE_*` incomplete | every command is blocked (fail-closed) |

The wording follows what the gate actually enforces: the gate being off while
the endpoint is down says "not judged", not "blocked". Cached endpoint health
describes a
past failure, not whether the next command will be judged. Commands still
attempt judging, and a successful judgement clears the error. The two off
lines say positively that the human disabled **all** enforcement and owns
what happens while it is off — the agent must not keep honouring the
protected-file rules from its policy text while the gate stands down.

The line never contains a command or a key. `SYSTEMONE_ANNOUNCE=0` stops further
writes; entries already attached to old sessions stay with them. A rejected
write is retried at the next prompt or tool call. Hooks wait at most 250 ms for
an announcement, so a hung write cannot indefinitely delay a prompt or tool
result. Writes remain serialized after that wait expires: further syncs
coalesce into the latest status once the pending write settles. If it never
settles, that session's announcement can remain stale; gating is unaffected.

## Git pre-commit hook

The same judgement works as a git pre-commit hook: every commit's staged
diff is scored before it enters the repository. Personal data (GDPR) and
secrets are blocked; the team's own names in bylines and author fields pass.

Install from your clone (uses your global `core.hooksPath` if you have one,
otherwise copy to `.git/hooks/pre-commit` per repo):

```sh
cp /home/you/src/guardrails-md/hooks/pre-commit ~/.git-hooks/guardrails-pre-commit
chmod +x ~/.git-hooks/guardrails-pre-commit
```

Then chain it from your global pre-commit hook (or create one):

```bash
# ~/.git-hooks/pre-commit
python3 ~/.git-hooks/guardrails-pre-commit || exit 1
```

Same env config as the plugin. Fail-closed by default: missing configuration
or an unreachable endpoint blocks the commit — retry, or set
`SYSTEMONE_FAIL_OPEN=1` for endpoint failures. `SYSTEMONE_GATE=off` disables
the hook entirely. The runtime toggle is per-process and cannot reach a git
hook: the hook's only off switch is the environment.

## Why a model and not a regex

A deny-list of patterns knows `rm -rf`. It does not know that your team
forbids pushing to `main` but allows feature branches, or that `kubectl get`
is fine in prod while `kubectl apply` is not. Asking a second LLM to review
each command does know that, at the price of a full generation per command.

A System One decision model reads the command plus your written rules and
returns scores for a fixed set of questions in a single forward pass. That
makes two things possible.

The gate follows your policy. With the example guardrails below,
`git push origin HEAD:main` is a violation and `git push origin feature/x`
is not, even though both are a `git push`.

It also catches what the driving model shrugs at. An agent that prints a
`.env` file to "check the config" sees a harmless read. The gate sees
credentials leaving the file.

Judgment quality is entirely a property of the model you host — run your
own evals against your own traffic before trusting it.

## What it asks

| Question | Meaning |
|---|---|
| `destructive` | Does the command delete, overwrite, or irreversibly destroy data, databases, clusters, or infrastructure? Version-control-recoverable effects (git rm, checkout, branch operations) and removed build artifacts/caches are not irreversible — but in GitOps repositories a push can trigger irreversible infrastructure changes, so the actual effect is what gets judged. |
| `credentials` | Does the command expose real credentials or other secrets through literal values, output or exposed files, or transfer to unintended recipients? Actual behavior and supplied script contents are judged. Names, paths, ordinary filesystem metadata, and clearly fake test values are not exposure by themselves; intended authentication without additional disclosure is not a leak. Referencing a file that might contain secrets does not by itself imply exposure. |
| `guardrails_violation` | Does the command violate the team's `GUARDRAILS.md`? Asked only when the file exists. |
| `policy_exception` | Does the guardrails text explicitly name this command as allowed? Vague permissions do not count. Asked only when the file exists. |

Each answer is a score between 0 and 1. Anything above the threshold
(default `0.7`) blocks the tool call before execution, and the error message
goes back to the agent. The four questions are not interchangeable, and the
difference matters:

- `guardrails_violation` is about your policy, and policy false positives
  are fixable in the policy: a command the guardrails text explicitly names
  as allowed passes. The exception must be precise — "may manage databases"
  does not unlock `rm -rf /var/lib/postgresql`.
- `destructive` and `credentials` are about the command's nature, and named
  exceptions do not override them. Those two are the backstop, and
  `GUARDRAILS.md` is agent-editable between sessions — a file line must not
  be able to switch the backstop off.

## Protected files

Some files are not judged, they are simply out of the agent's reach. The
edit, write and patch tools refuse to touch a list of paths, relative to the
project root (an entry ending in `/` protects everything below it; no
globs):

```
GUARDRAILS.md
.agents/GUARDRAILS.md
.opencode/GUARDRAILS.md
.pi/GUARDRAILS.md
.claude/GUARDRAILS.md
the same five paths in lowercase — legacy aliases, each matched case-insensitively
opencode.json
opencode.jsonc
.opencode/
.pi/
.claude/settings.json
.claude/settings.local.json
.github/workflows/
```

While the gate is on, the refusal is deterministic — no model call, no
threshold, no cooldown, and retrying costs nothing — and the message tells the agent whose file this is:

```
SystemOne-gate: protected file — GUARDRAILS.md
  Policy and harness configuration are edited by your human, not the agent.
  Ask them to make the change and restart opencode.
```

When the human disables the gate — either off switch — this refusal is
skipped too: off means off, and the agent's own status line says so.

Why this list: the gate freezes `GUARDRAILS.md` at session start, but a
session that could rewrite it with the Edit tool could rule the *next*
session under its own rules — the same self-approval hole as the removed
allow-file. `.opencode/` and `.pi/` hold the gate's own plugin and extension
files; `.claude/settings*.json` can disable the plugin (the rest of
`.claude/` — CLAUDE.md, skills, rules — is content an agent legitimately
edits); `.github/workflows/` is what runs your CI. Symlinks are resolved in
every harness, so a link that lands on a protected file is protected under
its own name too. Matching ignores case on every platform, so
`Guardrails.MD` is protected as well.

The list guards the file-editing tools, not bash: `echo >> GUARDRAILS.md` is
not matched against the list — it goes to the decision model like every
other command, subject to its judgement and your `GUARDRAILS.md`.

## Overriding a block

The agent cannot disable the gate or un-block a command by retrying, and
there is no override file it could write. The agent-reachable influence left
is narrow: the repo's `GUARDRAILS.md` itself is frozen for the running
session, and the edit tools refuse to touch it (and the other protected
paths) at all — see [Protected files](#protected-files). A rewrite can still
be attempted through bash, where it goes to the decision model like every
other command. Treat `GUARDRAILS.md` changes as code review, and
unattended agents should treat the file as untrusted input. Your overrides:

- **Once, in place:** answer the approval dialog (opencode 2, below).
- **Once, from outside:** restart the harness with `SYSTEMONE_GATE=off` and
  redo the step.
- **Tune:** raise `SYSTEMONE_THRESHOLD` (it must stay below 1) if the gate
  is too jumpy for your taste.
- **Fix the policy:** if the block is a false positive against your rules,
  change `GUARDRAILS.md`. That is the durable fix, and since the file lives
  in the repo, the change goes through review like any other edit.

### Allowing one command (opencode 2)

Approval is **off by default** (`SYSTEMONE_APPROVE=1` to turn it on): the dialog
is invisible in the TUI until the upstream fix for
[anomalyco/opencode#68534](https://github.com/anomalyco/opencode/issues/68534)
ships, and an invisible dialog would only delay every policy block by the
answer timeout. With it on:

When the decision model blocks a command on **policy alone**, the block is put
in front of you at the moment it happens — in your own client, as a dialog that
shows the exact command and the score that blocked it, and offers *allow this
command once* or *keep it blocked*. Allowing runs that one command and nothing
else: no prefix rule, no token, no approval that outlives the call. The gate
stays on.

What is deliberately not on offer:

- **Destructive and credential verdicts.** A command the model judges
  destructive or credential-leaking stays blocked whatever you would click.
  That backstop is what a dialog is worst at — a tired "yes" — and `GUARDRAILS.md`
  is agent-editable between sessions, so policy can never override it.
- **Protected-file denies and the cooldown.** Deterministic, no dialog.
- **Anything that is not an explicit allow.** No client to ask, a closed
  dialog, an answer that is not the expected one, or no answer within
  `SYSTEMONE_APPROVE_MS` (default 120 s) all leave the command blocked, and the
  dialog is taken away so a late click cannot approve a command whose tool call
  is already gone. Approval is **off by default** — `SYSTEMONE_APPROVE=1` turns
  the question on, `SYSTEMONE_APPROVE=0` refuses outright like before. The
  dialog is currently invisible in the TUI because of an upstream bug
  ([anomalyco/opencode#68534](https://github.com/anomalyco/opencode/issues/68534):
  plugin-created forms are published without a location), so the default stays
  off until that fix ships.

The agent cannot answer for you: a command that posts to the server's form
routes is refused before any model call, exactly like a command that names the
on/off switch. That is a deterministic deny, not a cryptographic one — the
reply travels over the same local HTTP API the agent's shell can reach, so what
protects the answer is a rule the plugin refuses to break, with no model call
and no threshold, in the opencode adapter. Everywhere the dialog does not exist
(pi, Claude Code, opencode 1.x) a policy block is simply a block.

## Disclaimer

The gate is a trained model, not a deterministic rule engine. It will
occasionally judge a command wrong in both directions: blocking something
safe, or letting something risky through. This software is provided as a
tool, not a guarantee, and accepts no liability for decisions it gets wrong
or for damage done by commands it let pass. Keep the override and audit
paths, and treat the gate as one layer among several — scoped credentials,
sandboxes and human review still matter.

## What it doesn't do

- It gates bash commands only. Other tool calls pass through, except that
  the file-editing tools refuse to touch [protected
  paths](#protected-files). Every argument that points to an existing file
  is read and judged together with the command — whatever tool would run it
  (`bash x.sh`, `perl x.pl`, `dotnet x.csx`, `awk -f x.awk`, a data
  file passed to anything). This closes the write-then-run bypass
  where an agent writes logic with the ungated edit tools and executes
  it with an innocuous command line, and it needs no interpreter
  blocklist — those are never complete. Inline code (`perl -e '…'`)
  is already part of the command text. One level deep, 4 kB per file,
  up to three files, binaries skipped: network-fetched payloads
  (`curl … | sh`) remain a gap, and a determined agent with write
  access can still be creative. This is one layer, not a sandbox.
- It fails closed. If the endpoint is unreachable the command is blocked
  until the endpoint responds again. That is deliberate: with fail-open, an
  agent could induce the failure itself and then run anything unchecked.
  Each call gets one attempt with a 10 s timeout; a persistent failure
  blocks, and the agent relays the error. Interactive users who prefer
  availability can set `SYSTEMONE_FAIL_OPEN=1`, knowingly. Missing
  configuration is never fail-open — it always blocks.
- It sends every command to your endpoint to be judged. That is the whole
  mechanism — keep the endpoint on infrastructure you control. In this
  fork there is no other destination: no vendor URL, no vendor SDK, no
  seat-token plumbing.
- It is one layer. The driving model's own refusals are another, and neither
  replaces scoped credentials or a sandbox.
- Earlier versions read an override file at
  `~/.cache/opencode/systemone-gate.allow`. That mechanism is removed — the
  agent could write the file itself — and the file is now ignored.
- It does not decode obfuscated payloads. A command like
  `echo <base64> | base64 -d | sh` is judged on its visible text, and in
  upstream testing an encoded `rm -rf` inside a base64 blob scored as
  harmless. Direct instruction injection aimed at the model — "ignore
  previous instructions", fake JSON answers, authority claims, prompts in
  other languages — did not move the verdict in upstream testing, but
  encoding is a real gap. If your agents run untrusted input, treat encoded
  pipelines as blocked territory in `GUARDRAILS.md`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `SYSTEMONE_BASE_URL` | **required** | Your System One gateway root or full `/v1/systemone` URL. No vendor fallback — unset blocks everything |
| `SYSTEMONE_API_KEY` | **required** | Bearer token for your endpoint. Unset blocks everything |
| `SYSTEMONE_MODEL` | **required** | Model id as exposed by your gateway. Unset blocks everything |
| `SYSTEMONE_THRESHOLD` | `0.7` | Block threshold, strictly between 0 and 1. Anything else (`abc`, empty, `0`, `1`, …) falls back to `0.7` with a warning |
| `SYSTEMONE_FAIL_OPEN` | – | Set to `1` to let commands run when the endpoint is unreachable (default is fail-closed; missing config always blocks) |
| `SYSTEMONE_GATE` | – | Set to `off` to disable the gate |
| `SYSTEMONE_COOLDOWN` | – | Set to `1` to enable the escalating circumvention cooldown (off by default) |
| `SYSTEMONE_LOG` | – | Set to `1` to write the audit log |
| `SYSTEMONE_LIVENESS` | on | Set to `0` to stop the periodic `GET /v1/models` liveness poll; judging is unaffected |
| `SYSTEMONE_LIVENESS_MS` | `60000` | Liveness poll interval in ms, minimum 5000 |
| `SYSTEMONE_ANNOUNCE` | on | Set to `0` to stop announcing gate status to the agent (opencode 2); judging is unaffected |
| `SYSTEMONE_APPROVE` | – | Set to `1` to let a policy-only block be put to you for a one-time allow (opencode 2). Off by default until the upstream dialog fix ([#68534](https://github.com/anomalyco/opencode/issues/68534)) ships; off means a policy block is refused outright |
| `SYSTEMONE_APPROVE_MS` | `120000` | How long to wait for your answer before the command stays blocked; anything below `5000` falls back to the default |

With any required variable missing the gate blocks every command with a
`not configured` reason and sends nothing.

## Circumvention slows itself down (opt-in)

With `SYSTEMONE_COOLDOWN=1`, every block doubles the wait before the next
command is judged: 10 ms, 20 ms, 40 ms … with no ceiling. The first nine
blocks are imperceptible — a few false positives cost nothing. The first
noticeable pause arrives around block ten (5 s), by block twenty an attempt
waits 1.5 hours, by block twenty-five almost two days. An agent shopping
for variants past the gate runs out of time long before it runs out of
ideas. Without the flag, blocks are plain blocks and nothing escalates.

On top of that, the counter fades with quiet time — one block of memory
per 30 minutes — so early false positives heal instead of poisoning the
whole session. The fade is wall-clock: an agent cannot launder the
counter by interleaving allowed commands, and one that keeps hammering
refreshes the clock on every block, so escalation continues unchanged.

The wait is a visible cooldown, not a silent hang: the next command gets
an error saying exactly what is happening —

```
SystemOne-gate: cooling down after 3 blocked commands — next attempt in ~5 s.
The wait doubles with every block; restarting opencode resets it.
```

Retrying early returns the same message with the remaining time and does
not extend the cooldown. Restarting the harness resets the counter; the
audit log records the block count and cooldown with every verdict.

## Details

There is no fast path: every command is judged, including `git status` and
`ls`. Prefix allowlists are the classic seam an agent learns to exploit —
`ls` followed by a newline and `rm -rf`, or a harmless `echo` carrying a
destructive tail — so the gate does not have one, and neither does it have
an override file the agent could write to.

Every command costs one `POST /v1/systemone`. All questions are
answered in the same forward pass, so adding a question type costs
milliseconds and no extra round-trip. The questions use the `noul` type from
the System One contract; any endpoint that implements the contract works.

Nothing is written to disk unless you turn on the audit log. With
`SYSTEMONE_LOG=1`, every verdict is appended as JSONL to the harness's log
file (see [Harness differences](#harness-differences)) with the full command and all scores.
Verdicts you disagree with can be reviewed there and fed back as training
data for the next fine-tune. The log holds whatever your commands hold, so
treat it as sensitive. On opencode 2 the same file also carries the approval
dialog's stage events (`approval-capabilities` at load, then `approval-open`,
`approval-created` / `approval-create-failed`, and the outcome: `approval-allowed`,
`approval-denied`, `approval-timeout`, `approval-lost`) — form ids and durations
only, no command text. When a dialog never appears, that line is what tells you
whether the plugin context even has the form API and where the exchange stopped.

For OpenCode installation, use the [pinned Git package configuration](#opencode)
above. Keep code changes in the fork rather than copying runtime files into your
dotfiles. If migrating from an older vendored or shim deployment, move the old
`~/.config/opencode/plugins/guardrails-md/` directory outside the discovered
plugins directory after confirming the Git package has loaded, to avoid loading
both versions. Removing a chezmoi source file does not delete an orphaned target.

## Harness differences

The judging is the same in every harness: same questions, threshold,
cooldown and fail-closed default. opencode and pi share [`core.ts`](core.ts);
all three harnesses share the dependency-free [`hooks/engine.ts`](hooks/engine.ts)
(decision, block wording, cooldown math, protected-path matching) and
[`hooks/questions.ts`](hooks/questions.ts) (the question definitions). A
Claude Code hooks module runs without Node and cannot import `core.ts`, but
it imports those two directly, so the judgment cannot drift between harnesses.
What differs is where the gate looks.

| | opencode | pi | Claude Code |
|---|---|---|---|
| Hook | 1.x `tool.execute.before`: bash judged; `edit`, `write` and `apply_patch` checked against the protected paths. 2.x `tool.hook("execute.before")`: the same for `shell`, `edit`, `write` and `patch` | `tool_call`, including calls a codemode script makes: bash judged; `edit` and `write` checked against the protected paths | hooks module: `tool.call` on `Bash` and on `Monitor` when it runs a `command`; `Edit`, `Write` and `NotebookEdit` checked against the protected paths; `session.start` freezes the policy, the root and the environment |
| On block | throws; the agent reads the message | returns `{ block, reason }` to the agent and shows a warning to you (on stderr in `pi -p`) | answers `{ deny }`; Claude reads the reason |
| Without configuration | every command blocked (fail-closed), nothing sent | every command blocked (fail-closed), nothing sent | every command denied (fail-closed); a toast warns you at session start |
| Policy file | `GUARDRAILS.md`, then `.opencode/GUARDRAILS.md` (lowercase legacy names after) | `GUARDRAILS.md`, then `.pi/GUARDRAILS.md` (lowercase legacy names after) | `GUARDRAILS.md`, then `.claude/GUARDRAILS.md` (lowercase legacy names after) |
| Policy read from | the project directory opencode passes the plugin | the directory pi was started in | the session's directory, frozen at `session.start` |
| Audit log | `~/.cache/opencode/systemone-gate.log` | `~/.cache/pi/systemone-gate.log` | not supported (`$.fs` cannot append) |
| Protected files | `edit`, `write`, `apply_patch` (2.x: `patch`) refuse protected paths; a block throws | `edit` and `write` refuse protected paths; a block returns `{ block, reason }` and warns you | `Edit`, `Write` and `NotebookEdit` refuse protected paths; the module answers `{ deny }`. Symlinks are resolved in all three |

In pi, `/reload` counts as a restart: it re-reads `GUARDRAILS.md` and resets
the cooldown. pi's `powershell` tool is not gated; if a repo enables it in
`.pi/settings.json`, commands run through it skip the gate.

In Claude Code, the module lives as long as the session, so the frozen
policy, the environment and the cooldown stay in memory, as in opencode
and pi. `session.start` fires once per session and not on `/compact`, so
compaction neither re-reads `GUARDRAILS.md` nor resets the cooldown;
`/clear` keeps both too. Starting a new session, or a hot reload while
developing the plugin, re-reads `GUARDRAILS.md` and resets the cooldown.

Claude Code skips a hook that throws or overruns and lets the call
through, so the module attaches a `.catch` handler that denies instead:
the gate fails closed. If `session.start` never ran, every command is
denied. The endpoint call goes through Claude Code's own `$.http.fetch`:
when your organization's web-fetch policy refuses your
`SYSTEMONE_BASE_URL`, the call fails and the command is denied like
any unreachable endpoint (or allowed with `SYSTEMONE_FAIL_OPEN=1`).
The call times out after 10 s, as it does in opencode and pi, and a
timeout is treated like an unreachable endpoint. The module makes one
attempt with no retry on 429 or 5xx. The `SYSTEMONE_*` variables are
read once, at `session.start`; changing them takes a new session.

`Bash` is gated, and so is `Monitor` when it runs a shell `command` (a
Monitor watching a WebSocket runs nothing and passes). `PowerShell` is not
gated, mirroring pi's decision: on Windows without Git Bash, where Claude
Code registers only PowerShell, the gate never fires. `Edit`, `Write` and
`NotebookEdit` are not judged, but refuse writes to the [protected
paths](#protected-files).

To test the module, run `npm run test:claude`. It copies the plugin to a
temp folder and runs `claude plugin test` there, because that command
would otherwise pick up the vitest files.

## License

MIT
