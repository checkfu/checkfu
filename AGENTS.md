# Principles

## Stack

We build with Effect, Effect UI, and Alchemy, and deploy only on Cloudflare. Read `node_modules/` before writing code; these libraries move faster than training data.

## How to work

- **Understand first.** Read the code and git history before editing. State the goal and the smallest change that meets it.
- **Stay unblocked.** Make reversible choices and explain what you picked. Settle open questions with a quick prototype, not debate. Stop only for irreversible actions (deploy, data deletion, force-push, external messages), and never run `git stash` or destructive resets in a shared checkout.
- **Isolate bulk work.** Send large searches and parallel tasks to fresh subagents or worktrees. Inspect every diff you delegate.
- **Clean up.** Cut narrating comments, speculative guards, and dead code. Keep comments only for constraints code cannot express. Write plain, direct prose.

## Engineering

- **Design first.** Name the data shape before writing logic. On hard work, compare two designs: one owner per state, one way per task, least caller knowledge. Redesign from first principles instead of patching.
- **Experience first.** Choose user experience over convenience. Ship less, polished.
- **Subtract before you add.** Prefer deletion and the smallest diff. Remove dead code first, inline one-caller wrappers, shrink mutable scope, and delete old paths when you migrate callers.
- **Model the domain.** Make invalid states impossible with schemas, tagged unions, and exhaustive checks. Validate once at boundaries; trust types inside and keep logic pure.
- **Separate state, stay idempotent.** Remove sharing before adding locks. Make state changes converge across crashes and retries.
- **Fix root causes.** Reproduce first and trace to the cause; a guard fixes only a legitimate state. Fix the pattern, not one instance. After two failed fixes on one assumption, write it down and test it directly.
- **Build the lever.** Script non-trivial or repeated work instead of doing it by hand.
- **Encode lessons in structure.** Fix repeat mistakes at the highest level that holds: architecture, types, a lint, a test, prose last. Delete prose once code enforces it.

## Verification

- **Prove it works.** Check the real thing (running app, runtime, browser, real output), never "it compiles". Run the repo's checks from `package.json`; never hand the human a check you can run. On risky changes, look past grep and prove safety by running code.
- **Test behavior, not internals.** Start bugs with a failing public test when practical; prefer a real run over mocks. Keep tests that fail when behavior breaks and survive refactors.
- **Sequence small units.** Land one verified step at a time. Never weaken a check to pass.
- **Explain the number.** Before reporting a speedup or metric, prove what limits it, that the work ran error-free under realistic tuning, and that it repeats. Otherwise call it inconclusive.
- **Report honestly.** End with what passed, the evidence, and what you did not run (say if UI was not seen in a browser). Inconclusive is not a pass.
