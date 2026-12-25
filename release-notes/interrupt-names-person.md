# An interrupt records who stopped the turn

A `user.interrupt` event takes an optional `actor` and shows it in the session's events. Sent with a session token that was minted for a person, it is recorded for that person. Anyone in a shared session can still stop any person's turn.

A session token may now send `user.answer` with the `actions:respond` scope as well as with `events:write`. A token that holds only `actions:respond` can now answer a question of the `ask_user` tool. It still cannot answer for another person.

Config changes: none
