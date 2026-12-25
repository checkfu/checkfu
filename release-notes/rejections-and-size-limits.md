# `command_rejected` counts every refused request, and a `413` names its limit

The `command_rejected` metric now has one point for each `4xx` answer of the API. Before, it missed most of them, such as a message to a terminated session. Its tags changed: `blob2` is the error's `type`, such as `conflict_error`, and `blob3` its `code`, such as `resource_not_found`, or `none` when the error has no code. A query that filters on `blob2 = 'domain'` or on the old names in `blob3` finds nothing new.

A request whose body is too large is refused with the limit of that route in bytes, on the API and on the MCP server.

Config changes: none.
