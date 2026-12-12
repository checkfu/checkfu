# Domain

`@checkfu/domain` holds pure domain types, Effect Schemas, IDs, validation helpers, automation graph evaluation, and workspace/session contracts shared by `@checkfu/api`, `@checkfu/sdk`, `@checkfu/cli`, and `@checkfu/app`.

Durable state, SQLite schemas, and transactional transitions live directly in SQLite Durable Objects under `apps/api/src/` (`TenantDO`, `SessionDO`, `AutomationDO`, `AutomationRunDO`, `RepoLineageDO`).

Run tests with:
`bun run --cwd packages/domain test`
