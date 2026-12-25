# A repeated message answers with the turn it has, whatever the session does now

When a `user.message` is sent again with the same event ID or `Idempotency-Key`, and the session already has it, the answer is the turn it was given. This now also holds after the 24 hours in which receipts are kept, and while the workspace is paused, runs its limit of sessions, or the session waits for an approval: a call that waits keeps waiting. A new message is still refused in a paused or full workspace, and a message that was taken back can be sent again.

Config changes: none.
