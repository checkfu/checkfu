# Clients follow a handed-over message to the turn that answers it

When a message handed to the running turn has to wait for a later turn, `runWithLocalTools` in the TypeScript SDK and `run_with_local_tools` in the Python SDK now follow it there and return that turn's answer. They returned the ended turn's text before. When the ended turn holds waiting messages back, as after a refusal, they return its stop reason.

`checkfu sessions connect` prints a line for such a message, and with piped input it waits for the later turn. The Dashboard shows a line in the Session's transcript.

Config changes: none.
