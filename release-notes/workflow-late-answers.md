# A refused workflow answer says what happened to the wait

An answer that a workflow run cannot take still gets a 409, and its message now says how the wait ended (approved, declined, received, cancelled, or expired and when) and what the run does now: where it waits and until when, that it is going on, or that it has finished, failed or was cancelled. The CLI, the MCP server and the Dashboard show the same message.

Repeating the answer to an approval inside a parallel branch succeeds after the branch has finished, as it does for the run's own approvals.

A branch takes no new answer once its run, or a branch above it, has ended or is being cancelled.

While a workspace is paused, the message says that the answer was not recorded, when the wait ends and that you can answer again after the workspace resumes.

Config changes: none.
