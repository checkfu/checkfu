# Checkfu

Before pushing, run `bun run check && bun run typecheck && bun run knip`, plus the tests next to
what you changed: `bun x vitest run <file>` in that package, or
`bun run --cwd apps/api test:workerd test/workerd/<File>.workerd.ts` for a workerd test. CI runs the
full suites, so there is no need to run them all here.

Pull requests do not run the workerd, journey or browser suites; they run on `main` after merge.
To run one before merging, start `verify-candidate.yml` with the group from
`tools/release/Journeys.ts`.

`@checkfu/harnesses` and `@checkfu/integrations` live in their own repositories. Change them there,
then move the pin in `package.json` here.

Do not move or rename `apps/api/test/persisted/Persisted.lock.json`. Released CLIs read that path.
