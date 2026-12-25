# Give the last agent step the whole output of earlier steps

A workflow that ends in an agent step without exits starts a session with that step's prompt. The prompt now holds the whole output of an earlier step also when it is larger than 2 KB.

A run that was interrupted while it started this session now starts it, or finds the one it had started, and ends as `started`. The session gets the message once.

An automation that reuses a session sends each agent step's message once to the session the step took, also when the run is interrupted. If that session was archived or deleted before it got the message, or has too many waiting messages, the run fails and says so.

Config changes: none
