# A repeated message answers with the turn it has, whatever the session does now

When a `user.message` is sent again with the same event ID or `Idempotency-Key`, and the session already has it, the answer is the turn it was given. This now also holds after the 24 hours in which receipts are kept, and while the workspace is paused, runs its limit of sessions, or the session waits for an approval: a call that waits keeps waiting. A new message is still refused in a paused or full workspace.

A message that still waited when its session was archived or ended never runs, so its repeat is refused as for any ended session. For one that waited before this release, the receipt still answers for up to 24 hours. A message that waited too long for a running slot and was dropped answers 409 with the code `admission_timeout`, also when the repeat has `scheduled_for` or `repeat`: a new event ID sends it again. To send a message again after it was taken back, use a new event ID, and a new `Idempotency-Key` if you send one: the old ones answer for the message that was taken back. A user or system message with the event ID of an earlier event of another type is refused, also after 24 hours and also when it is scheduled.

Config changes: none.
