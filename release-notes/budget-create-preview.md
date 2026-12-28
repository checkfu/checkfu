# Preview a new budget before creating it

Pass `--dry-run` to `checkfu budgets create` or send `dry_run: true` to `POST /v1/budgets` to see the proposed thresholds and their effect without saving a budget. The preview leaves the idempotency key available for creation.

Config changes: none
