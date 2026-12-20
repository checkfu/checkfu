# The audit log records incoming endpoints and OAuth clients, once per change

The workspace audit log now records these changes:

- An incoming endpoint created, with its type and automation.
- An incoming endpoint's signing secret set.
- An incoming endpoint revoked.
- An OAuth client created, with its service and client ID.
- An OAuth client deleted.

A repeated call that changes nothing adds no record. That covers an idempotent replay of an OAuth client create, a second revoke or delete, archiving an API key that is already archived, and a custody rewrap page that changed nothing and found no locked secret. A record never holds a secret.

Config changes: none.
