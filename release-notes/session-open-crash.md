# A session whose creation was cut off no longer stays half made

If the server stopped while it was creating a session, or a step of the creation failed, before the session was listed, the session's title and settings could stay in storage. Sending the same create request again could then answer `201` with a session that had no title and was never listed. The unfinished session is now erased, and sending the request again creates it in full. A subagent whose start was cut off now receives its task when the start is tried again.

Config changes: none.
