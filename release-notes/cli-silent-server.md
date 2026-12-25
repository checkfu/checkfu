# The CLI no longer waits for ever for a server that stays silent

- `checkfu run --timeout SECONDS` covers the whole command, also finding the Agent and opening the Session. When the time ends before that, it exits `7` and says that the prompt was not sent.
- Every other request of the CLI ends with exit code `7` when no answer starts within ten minutes, the time the SDKs give an attempt. A large upload gets more time. After a write, the message says that it may have been done.

Config changes: none.
