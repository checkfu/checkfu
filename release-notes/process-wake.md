# Wake a session when a background command ends

The agent's `process_start` tool takes `wake_on_exit`. When the command ends, the session gets a message with its exit code, which starts a turn if none is running, so an agent can start a long build, end its turn and carry on when the build is done. Before, it had to hold the turn open with `process_watch`, for at most 10 minutes a call.

Up to 8 processes of a session may wait this way. A process that stops because its machine went to sleep or was lost wakes the session too and says so. One stopped with `process_stop`, or whose end the agent has already read, does not.

Config changes: none.
