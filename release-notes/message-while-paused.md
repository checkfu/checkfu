# A message sent while a turn waits for answers starts the next turn

A `user.message` sent while a turn waited on `requires_action` was refused with `409 session_awaiting_action`, so a person who changed their mind while the agent waited for an approval had to interrupt first. Now the message ends the waiting turn as `user.interrupt` does: its waiting calls never run, a late answer to them is refused, and the log shows the `user.interrupt` before the message. Then the message starts the next turn. A `system.message` sent while paused is still refused with `409`.

Config changes: none
