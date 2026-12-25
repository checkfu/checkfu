# Let a long bash command go on in the background instead of stopping it

A `bash` call now waits 30 seconds for its command. A command still running then is no longer stopped after 120 seconds. It goes on as a background process, the call returns its ID and its output so far, and a message starts a turn when it ends. The `process_read`, `process_watch`, `process_stop` and `process_list` tools work with it.

`wait_seconds`, from 0 to 600, sets how long the call waits. `timeout` still stops the command, and a call with only `timeout` waits until then, as before.

Interrupting a turn stops the commands it left running this way, and `process_start` with `wake_on_exit` too. Ended commands start at most 100 turns in a row; after that the session waits for a message.

Breaking: an agent can now end its turn while a command it started with `bash` still runs, since a call without `wait_seconds` or `timeout` waits 30 seconds and no longer up to 120. If your app needs a command's result in the same turn, tell the agent to set `wait_seconds`. The wait is short so that a long build or test run no longer holds the turn, or gets stopped half-way.

Config changes: none.
