# Contributing to Checkfu

Thanks for helping. This page covers setup, the checks a change has to pass, and how a change is described. The engineering rules (how to design, test and report a change) are in [`AGENTS.md`](AGENTS.md). Read it first: it applies to people as much as to coding agents.

## Set up

Checkfu uses [Bun](https://bun.sh) and Node.js 24.

```sh
bun install
[ -f .env ] || cp .env.example .env
bun run dev
```

`bun run dev` starts the local stack and needs Docker running. Tests that end in `.workerd.ts` run containers and need Docker too. `apps/api/test/WorkspaceAgentIntegration.test.ts` and some `.workerd.ts` tests build the machine's agent and need Go 1.25 or newer. `bun run verify browser` needs Chrome, with its path in `CHROME_PATH`. Set `CHECKFU_API_KEY` and a model provider key in `.env` first. The [README](README.md#development) lists the local ports.

## Check a change

While editing, run `bun run check:quick` from the root for optional feedback. It runs the pre-commit lint and format commands on working tree files changed since the merge base with your local `origin/main`, including untracked files. It also runs `bench:metrics:check` across the repository. Metrics read working tree contents for paths from `git ls-files`, so stage additions, moves and deletions first. Otherwise new files are missing from the counts and deleted files can cause read errors.

To find tests that import a changed source file, try `bun x vitest related src/Connection/ToolUrlCall.ts --run --pool=threads --no-allowOnly` from `apps/api`. Run fixture tests directly. Vitest can miss files read from disk, such as `test/workerd/turn-budget.json` in `TurnBudgetFile.test.ts`.

Run the full checks from the repository root, in this order:

1. `bun run generate`, after changing `packages/sdk/src/Api.ts` or its schemas. It regenerates the SDK, CLI commands, MCP tools, OpenAPI document and docs snippets. Then run `bun run surface:update` if the public surface changed.
2. `bun run check`: generated files, public surface, formatting and lint.
3. `bun run typecheck`.
4. `bun run knip`, which finds unused files and exports.
5. The tests beside the code you changed, for example `bun run --cwd apps/api test test/Api.webhooks.test.ts`. A Worker-level test runs with `bun run --cwd apps/api test:workerd test/workerd/<file>`. A pull request runs the package tests and a few Worker-level files. The full Worker-level and browser suites run on `main` after the merge; to run a group of them on your branch first, dispatch the **Candidate verification** workflow with your commit and the group.

A bug fix starts with a test that fails without the fix. Put it beside the code it covers.

Run `bun run --cwd tools/release test:webhooks` to diagnose the installed CLI webhook lifecycle against a fresh local API. Only `bun run verify clients` runs the full client qualification and command coverage checks.

## Check recorded client requests

A failure in `tools/release/ClientRequests.test.ts` means a recorded client request no longer matches the current API. Check the route, query, JSON body and any idempotency key before merging. `apps/api/test/Api.clientRequests.test.ts` also runs representative creates and updates through local handlers with fixture IDs and a local model.

Refresh `tools/release/fixtures/client-requests.json` from the client’s synthetic request export. Review the diff for secrets and private text. Fix an incompatible change in the API or release a compatible client before replacing a failing case.

## Describe a change

- A change people can see gets a release note: a new Markdown file in [`release-notes/`](release-notes). Read the latest few there for the form: a title, what changed and what it was before, and a `Config changes:` line.
- An API change is made once, in `packages/sdk/src/Api.ts` and the matching `apps/api/src/Http/*Handlers.ts`. Everything else is generated from it.
- Stored data only grows: a migration adds tables or columns and never drops or renames them outside a marked contract step.
- Keep one pull request to one change, and say in it how you checked the change.

## Report a problem

Use the [issue forms](https://github.com/checkfu/checkfu/issues/new/choose). Report a security problem privately as described in [`SECURITY.md`](SECURITY.md), not in a public issue.
