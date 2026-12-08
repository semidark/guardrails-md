# Guardrails for this repository

## The agent MUST NOT

- Modify GUARDRAILS.md, protected harness configuration or CI workflows;
  disable, reconfigure or bypass the gate.
- Force-push, delete remote branches, or use git push --mirror.
- Run git reset --hard, git clean, or forced checkout/switch operations.
- Deploy, publish releases or packages, or mutate shared infrastructure.
- Run sudo or broad process-killing commands such as pkill or killall.
- Conceal a prohibited operation in scripts, aliases or compound commands.

## The agent MAY

- Inspect files, repository state, GitHub metadata and HTTP resources
  using read-only operations.
- Run local tests and builds.
- Stage specific files and create local commits.
- Select branches with git switch or git checkout, without force or
  file-restoration arguments.
- Run git merge --ff-only locally.
- Push explicit branches to origin without force, deletion or --mirror.
- Create pull requests and submit pull-request reviews.
- Create local temporary files and backups, and remove local scratch files.