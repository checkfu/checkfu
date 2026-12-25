# Interrupting a turn that waits for an answer keeps the message handed to it

A message handed to a running turn waits for a later turn when that turn ends without answering it. This now also holds when the turn waits for an approval or a custom tool result and is interrupted: the message gets the next turn, the event log says so with `user.message_requeued`, and the agent reads it once.

Config changes: none.
