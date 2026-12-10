@AGENTS.md

## Org edition (this fork)

This fork (`mohd-arz/token-monitor`) adds an office-wide shared-subscription monitor on top of upstream Token Monitor. Before any org work read, in order: `docs/org/DECISIONS.md`, `docs/org/CONTRACTS.md`, `docs/org/PLAN.md`.

- Org code stays additive: `src/org/`, `tests/org/`, `docs/org/`, `installers/`, `deploy/`. Upstream files get only `// ORG HOOK:` seams.
- Open PRs with `gh pr create --repo mohd-arz/token-monitor --base main` — never against the upstream `Javis603/token-monitor`.
- Never merge PRs; the owner verifies and merges.
