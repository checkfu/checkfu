# Each queued message waits its own hour

A message that waits for a running slot is dropped one hour after it was sent, whatever else waits in its Session. The `session.error` of type `admission_timeout` names the messages that were dropped. A later message keeps waiting, and the Session keeps its place in line for it. A message that never asked to wait for a slot stays in the Session.

If you use the local tool runners of the TypeScript or Python SDK, update the SDK right after the server: they now stop waiting only when the error names their own message.

Config changes: none.
