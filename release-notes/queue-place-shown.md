# The Dashboard and the CLI show that a message waits for its turn

When a workspace runs its most sessions at once, a waiting message no longer looks like silence. The Session page says that it waits for a running session of the workspace and gives its place in line when it was sent, and `checkfu sessions connect` prints `[status: queued (running_session_limit), position N]`.

Config changes: none.
