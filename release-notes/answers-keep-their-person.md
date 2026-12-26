# An answer keeps who gave it

The `actor` of a `user.custom_tool_result` or a `user.answer` is now kept: the recorded `user.custom_tool_result` event and the receipt carry it, as they do for `user.tool_confirmation`. With a session token that names a person, that person is recorded without sending `actor`. An answer that names no one has no `actor`, and neither have answers recorded before this release.

Config changes: none.
