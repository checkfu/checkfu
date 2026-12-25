# A turn that waited for an answer keeps what the user asked

When a turn waited for an approval, a tool result or a deadline for longer than the session stayed in memory, its reply was kept for later models without the message that asked for it. A model picked afterwards with `POST /v1/sessions/{session_id}/runtime` then read an answer to an empty question. The message is now kept with the reply. For turns stored without it before this release, it is read from the session's events when the next turn starts.

Config changes: none.
