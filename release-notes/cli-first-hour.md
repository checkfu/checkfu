# The CLI says what is wrong with a list entry, an empty ID, and `checkfu agent list`

- A flag that takes a list, given one value that is also not allowed, now names both faults. `checkfu webhooks create --event-types session.idle` answered only "Expected array".
- An empty ID, for example from a shell variable that was never set, is refused with "it is empty". The TypeScript clients say so too.
- `checkfu agent list` points to `checkfu agents list`, and `checkfu agent --help` names the `agents` commands.

Config changes: none.
