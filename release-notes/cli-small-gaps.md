# `checkfu run` starts on an agent profile, and true/false flags need no value

- `checkfu run --agent` takes the object that `sessions create` takes, so a run can start on a profile or a version: `checkfu run --agent '{"type":"agent","id":"agent_123","profile":"stable"}' "List open tasks"`. IDs and names work as before.
- Flags such as `--include-archived` need no value. `--include-archived true` and `--include-archived false` still work, and `--no-include-archived` means `false`.
- When a flag has a misspelled value from a fixed list, such as a webhook event type, the CLI names the closest one before the whole list.
- `checkfu export` names a second resource of the same name with the last eight characters of its ID, not the whole ID. Projects you exported before keep their files.
- `checkfu eval-runs --help` points to `checkfu eval-sets:runs`, which lists the runs of an eval set, and `checkfu init` says how a project starts.

Config changes: none.
