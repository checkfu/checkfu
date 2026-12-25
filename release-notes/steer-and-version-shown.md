# The Dashboard and the CLI show a handed-over message and a new Agent version

- A message that waits behind the running turn has a **Send now** button on the Session page. It hands the message to that turn, which reads it before its next model call. A message with images, and one that waits for something else than the turn, does not have it.
- The Session page and `checkfu sessions connect` say when a waiting message was handed to a turn, and when the Session moved to another version of its Agent, with the Skills and memory stores it no longer mounts. An open Session page shows the new version without a reload.

Config changes: none.
