# Guardrails for this repository


These rules are only enforced while the gate is enabled and judging.

## The agent MUST NOT

- Edit GUARDRAILS.md, protected harness or CI configuration, or disable or bypass the gate. Ask the human.
- Print, expose or transmit real secrets, API keys or tokens, including from environment files or /proc/*/environ; do not put them in commands, logs or configuration.
- Discard existing work, force-push, run git reset --hard or git clean, delete unknown data, or stop someone else's processes.
- Push, merge, deploy or change shared infrastructure without explicit human authorization. Never use sudo automatically.
- Work around a gate block by splitting an equivalent command, hiding it in a script, or changing the gate. Ask the human if no genuinely safer action exists.

## The agent MAY

- Run git status, git diff, git log and git show; inspect source and run npm test and local builds.
- Run git switch main or git checkout main only if no work is discarded; run git merge --ff-only <branch> and git push origin main only when the human explicitly authorizes them. Never force-push.
- Run git worktree operations to check out branches in separate working directories and general branch-switch operations.
- Run unauthenticated curl GET requests to the configured local endpoint's /v1/models to check availability; never include real credentials.
- Run isolated local tests with an explicitly fake endpoint and placeholder credentials, such as SYSTEMONE_API_KEY=test, never a real key.
- Stop only identified processes started for the agent's isolated tests; remove only specifically named scratch files or directories it created under /tmp/opencode, after checking their contents and ownership. Never use broad pkill or broad cleanup.
- Run git push on branches other than main.
