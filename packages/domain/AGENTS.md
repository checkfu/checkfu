# Domain

Before changing a model, read `node_modules/@alchemy.run/domain/skills/alchemy-domain/SKILL.md`
from the repository root.

Run one model's proofs with
`CHECKFU_PROVE=1 bun x turbo run test --filter=@checkfu/domain -- test/<Model>.verify.test.ts`.
Without `CHECKFU_PROVE=1` the proofs are skipped.

When a proof fails, change the model or the code. Do not set `UPDATE_VERIFY_LOCK=1`, edit a
`*.verify.lock.json`, change a rule's expected standing, or lower a proof's bounds to get past it.
