# A command that opened a session does not ask to be repeated

When a workspace already runs all the sessions it may, `checkfu sessions create` with a first message, `checkfu agents message`, `checkfu inbound-channels test` and `checkfu run` without `--session` leave the new session without a turn. They now exit with code `5`, and the message names the session and the command that sends the message to it. Each repeat of such a command would open one more session.

Breaking: these commands exited with code `7` in this case, which tells a script to repeat the command. On `5`, send the message to the named session with `checkfu run --session ID`. To repeat `sessions create` or `agents message` instead, pass `--key` or `--idempotency-key`: with one, the code is still `7`, and the repeat finds the same session.

Config changes: none.
