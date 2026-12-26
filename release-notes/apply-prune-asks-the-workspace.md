# `checkfu apply --prune` keeps what the rest of the workspace uses

- `--prune` archives an Agent or Environment only when no channel in the workspace uses it, also none made in the Dashboard. An Agent also stays while another Agent lists it as a subagent, or while a `consolidate` step reads its Sessions.
- When `checkfu apply` replaces a channel, with `--rotate-secrets` or after a change that needs a new one, the plan row says how many linked senders lose their link and that open pairing codes stop working.

Breaking: the plan row of such an Agent or Environment is `blocked`, and `checkfu apply --prune` stops with exit code 2 before it changes anything. Point the channel to another Agent or Environment, or take the Agent out of the other's `subagents`, then apply again. An API key that may not read channels or Agents also blocks these rows: use one that may. A server on 0.0.9 with channels switched off does not say so, and the rows stay blocked, also with `--force`: update the server first.

Config changes: none.
