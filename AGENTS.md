# Working in guardrails-md

A self-hosted "System One" decision model judges every bash command a coding
agent (opencode / pi / Claude Code) is about to run, plus a deterministic
protected-file deny. This is a **self-hosted-only fork**: no vendor endpoint,
SDK, or seat tokens — all judgment traffic goes to the operator's `SYSTEMONE_*`
endpoint and nowhere else.

Follow the repository's `GUARDRAILS.md` and the inherited instructions. The
human owns the policy and the protected harness and CI configuration: while
the gate is on, do not edit them or try to bypass their protections. **Off
means off:** when the human has disabled the gate (`SYSTEMONE_GATE=off` or
the runtime switch), every layer of this plugin stands down — judging, the
protected-file deny, and the switch/approval tamper denies — and the human
owns what happens while it is off; the protections written here and in
`GUARDRAILS.md` are scoped to the gate being on. The agent can never flip the
switch itself. Ask the human to apply policy changes and restart the harness
to load them.

## Commands

- `npm test` — run all vitest tests. No network or real endpoint is needed;
  tests mock `fetch`. Single file: `npx vitest run core.test.ts`. Single test:
  `npx vitest run -t "name fragment"`.
- `npm run test:claude` — runs the Claude Code hooks module under
  `claude plugin test`. Requires the `claude` CLI installed globally
  (`npm i -g @anthropic-ai/claude-code`); it copies the plugin to a temp dir.
- **There is no build, lint, typecheck, or format step** (no tsconfig / eslint /
  prettier). TypeScript is never type-checked — the only "build" is the CI parse
  + import-resolution check, and `--bundle` is what forces relative imports to
  resolve (a plain parse passes even when `../core.ts` is missing):
  ```sh
  npx --yes esbuild --bundle adapters/opencode.ts adapters/pi.ts hooks/register.ts \
    --outdir=/tmp/parse-check --platform=node --format=esm \
    --external:@opencode-ai/plugin --external:@earendil-works/pi-coding-agent "--external:node:*"
  ```

## Keep the hand-mirrored copies in sync

The same logic is duplicated in places that cannot share code — editing one
means editing the other to match:

- `core.ts` (shared engine for opencode + pi) ↔ `hooks/register.ts` (Claude
  Code hooks module) no longer duplicate the judgment logic: the
  dependency-free `hooks/engine.ts` (decision, block wording, cooldown math,
  protected-path matching) and `hooks/questions.ts` (the judge questions)
  are imported by both sides and must stay importable without Node — no
  imports, env/time/fs come in as parameters. What stays per-harness is the
  wiring: env access, filesystem and symlink I/O, transport, the fail-closed
  ordering, and the live off-check (`SYSTEMONE_GATE=off` is re-read live in
  each tool handler and passes before the fail-closed "no frozen policy"
  deny — off means off there too). The Claude module stays **frozen** toward
  new opencode features: the runtime switch and the human approval flow are
  not mirrored there.
- `adapters/opencode-rpc.ts` (the `GateRpc` contract) ↔ `adapters/opencode-gui.cjs`
  (Desktop widget: plain CommonJS, no imports, mirrors the schema by hand).
- `package.json` `version` ↔ `.claude-plugin/plugin.json` `version`.

`package.test.ts` enforces the version parity, the `exports` map, "no runtime
dependencies", and fails if any production file references a vendor host/SDK
(`berget` / `typesafe`). Do not reintroduce a fallback URL or vendor SDK.

## Invariants that must not break

- **Fail-closed.** `SYSTEMONE_BASE_URL`, `SYSTEMONE_API_KEY`, `SYSTEMONE_MODEL`
  are all required; if any is missing, every command is blocked and nothing is
  sent. `SYSTEMONE_FAIL_OPEN=1` covers transient endpoint errors only, never
  missing config.
- `GUARDRAILS.md` is read **once at gate/session start and frozen**. Do not
  hot-reload it — that reopens the self-approval hole (an agent weakening its
  own rules mid-session).
- The runtime on/off switch belongs to the human at the TUI, not the agent.
  `touchesGateSwitch()` in `adapters/opencode.ts` refuses agent shell commands
  that name the RPC id; keep the switch unreachable from a judged command.
- Protected-file denies are deterministic (no model call, threshold, or
  cooldown). Only an off switch skips them — `SYSTEMONE_GATE=off` or the
  human's runtime off, which is a full disable of the plugin. An endpoint
  failure or missing config never disables them, and the human's off switch must
  keep working in both cases. **Off means off:** while either switch is
  engaged, no layer — runtime deny, agent announcement, or policy text — may
  keep the agent from an action; the policy texts here are scoped to the gate
  being on. The runtime switch is in-memory and resets to on at every load;
  a persistent off is the human's `SYSTEMONE_GATE=off`.
- **Human approval is policy-only and fails closed, and it is opt-in.**
  `SYSTEMONE_APPROVE=1` turns it on; the default refuses policy blocks outright
  because the TUI dialog is invisible until anomalyco/opencode#68534 ships.
  Only a block whose single
  trigger is `guardrails_violation` is offered to the human (`Block.approvable`,
  set by `decide()`); destructive, credential, cooldown and protected-path denies
  never are. In `adapters/opencode.ts` every way of not answering — no form API,
  no session id, a failed create, a cancel, a dead event stream, a timeout, an
  answer that is not exactly `allow` — leaves the command blocked.
  `touchesApproval()` keeps a judged command from settling a form itself, the way
  `touchesGateSwitch()` does for the switch; both must be updated if the server's
  form or RPC routes ever change.

## Layout

- `core.ts` — the harness-free engine: `createGate()` → `check(command)` (model)
  and `checkPath(path)` (protected deny). `core.test.ts` is the main suite.
- `hooks/engine.ts` and `hooks/questions.ts` — the dependency-free shared
  judgment (decision, block wording, cooldown math, path matching, questions)
  imported by both `core.ts` and `hooks/register.ts`. No imports, ever;
  `hooks/engine.test.ts` covers them directly.
- `adapters/` — per-harness wiring. `opencode.ts` serves opencode 1.x
  (`server()`) and 2.x (`setup()`) from one default export; `opencode-tui.ts`
  and `opencode-gui.cjs` are the human's switch + status indicator and only
  mirror server state over `GateRpc`.
- `plugin/index.ts` and `plugin/tui.ts` are thin re-export shims for legacy
  opencode plugin discovery; the real code lives in `adapters/`.
- `hooks/` — the Claude Code module (`register.ts`, `hooks.json`) and the git
  `pre-commit` (Python; judges the staged diff). `test/claude/` runs only via
  `npm run test:claude` (excluded from vitest).

Quirks: the plugin ships as **raw TypeScript** (opencode/pi transpile on load),
so there are no runtime dependencies. `@opentui/solid/jsx-runtime` (used by
`opencode-tui.ts`) exists only inside opencode's runtime — vitest aliases it to
`test/jsx-runtime.ts` (see `vitest.config.ts`). Threshold / fail-open / cooldown
are read from `process.env` at module import, so tests `vi.resetModules()` and
re-import `core.ts` after setting env.

## Development hygiene

- Preserve existing work. Inspect `git status` and relevant diffs before
  changing files; back up existing files before modifying them.
- Run `npm test` after code changes, and the esbuild check above when you touch
  an adapter or `hooks/register.ts`. Test the affected adapters too.
- Keep judgment traffic on the configured self-hosted endpoint. Do not add
  vendor fallbacks or put real secrets in source, commands, logs, or output;
  when checking the endpoint by hand, do not print or log the API key.
- Commit, push, merge, or deploy only when the human asks. Authorization does
  not waive the branch-and-PR workflow below. Never force-push or reset the
  working tree to discard existing work.

## Branches, reviews and merges

- Make every repository change on a non-main branch and submit it through a
  pull request. This includes documentation, AGENTS.md and human-authored
  policy changes; there are no minor-change exceptions. Protected-file editing
  restrictions still apply.
- Never commit directly on main or push directly to main, including through
  refspecs targeting refs/heads/main. Do not merge a PR branch into local main
  and push it as a substitute for merging the PR through GitHub.
- Review the final PR changes before merging. If new commits are added after
  review, review those changes too. Required GitHub reviews and status checks
  must be satisfied; do not bypass them or claim an approval was submitted
  without confirmation.
- Merge only when the human asks, using GitHub's PR merge action (UI, CLI or
  API) and a merge method enabled by the repository. There is no
  fast-forward-only requirement. If the intended method is unclear, ask.
- Push only explicit non-main branches. After a GitHub merge, synchronize
  local main from origin without discarding existing work; do not push local
  main to complete or simulate a PR merge.

## Gate blocks and local tests

- Treat a gate block as a stop, not a challenge. Do not retry the same action
  as split commands or move sensitive arguments into a script. Choose a
  genuinely safer action or ask the human.
- Policy `MAY` exceptions can resolve policy violations, but cannot override
  the gate's destructive or credential verdicts. Do not promise that a policy
  edit will make a command pass.
- Use isolated test environments and clearly fake credentials. Keep scratch
  work under `/tmp/opencode`; identify test processes by PID before stopping
  them. Clean up only files and processes created for the test after verifying
  ownership and contents. Never use broad `pkill` or delete unknown data.
