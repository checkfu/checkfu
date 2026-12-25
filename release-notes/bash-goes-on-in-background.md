# Let a bash call hand a long command over to the background

A `bash` call can now set `wait_seconds`, from 0 to 600. A command that still runs when the wait is over is not stopped. It goes on as a background process, the call returns its ID and its output so far, and a message starts a turn when it ends. It may run for one hour in all, or for `timeout` seconds when the call sets one. The `process_read`, `process_watch`, `process_stop` and `process_list` tools work with it. A call without `wait_seconds` behaves as before.

These rules now hold for such a command and for `process_start` with `wake_on_exit`:

- An interrupt also counts while no turn runs. After it, no process that an earlier turn left running starts a turn, and a message about an ended process that still waits is taken back. The next message starts a turn as usual. Processes of an interrupted turn that were to start one are stopped.
- Ended processes start at most 20 turns in a row in a session. After that the session waits for a message.
- In a turn that an automation started, and in the session of a subagent, no process can start a later turn, because the automation or the parent agent takes the result when the turn ends. The agent is told to wait for the process instead.
- A process that ends while a turn waits for an approval or a tool result no longer ends that turn. Its message waits for the next turn.

Breaking: `process_start` with `wake_on_exit` is now refused in a turn that an automation started and in the session of a subagent. The result is taken when that turn ends, so the turn such a process started came too late to change it. Start the process without `wake_on_exit` and wait for it with `process_watch`.

Breaking: processes started with `wake_on_exit` start at most 20 turns in a row. The end of a later one starts none until someone sends a message, which starts the count again.

Breaking: the end of a process started with `wake_on_exit` no longer ends a turn that waits for an approval or a tool result. Answer or interrupt that turn, and its message is read in the next one. An interrupt takes the message back.

Breaking: `user.interrupt` sent to an idle session is now accepted and stored. It answered 409 before and changed nothing. No turn ends after it, so do not wait for a `session.status_idle` event.

Config changes: none.
