# The CLI says when a flag wants an ID, and names `--from` and `--to`

- A name given to an ID flag, such as `checkfu automations pause --automation-id "Inbox sweep"`, still exits 4. The message now says that the flag takes an ID and which command shows the IDs.
- `--created-after`, `--since`, `--until` and similar flags on `runs list`, `usage`, `audit` and `activity` point to `--from` and `--to`.

Config changes: none.
