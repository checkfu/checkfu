# `command_rejected` counts every refused request, and a `413` names its limit

The `command_rejected` metric now has one point for each `4xx` answer of the API. Before, it missed most of them, such as a message to a terminated session.

A request whose body is too large is refused with the limit of that route in bytes, on the API and on the MCP server.

Breaking: the two tags of `command_rejected` hold something else. `blob2` is now the error's `type`, such as `conflict_error`; it was always `domain`. `blob3` is now the error's `code`, such as `idempotency_key_reused`, or `none` when the error has no code; it was an internal name such as `CommandIdReused`. A saved query or alert that filters on the old values finds no new points. Remove `blob2 = 'domain'`, and replace a name in `blob3` with the code: `blob3 = 'CommandIdReused'` becomes `blob3 = 'idempotency_key_reused'`. Counts also rise, because refusals that were missed are now counted, so set alert thresholds again.

Config changes: none.
