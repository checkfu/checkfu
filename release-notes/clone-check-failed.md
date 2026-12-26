# A failed look for a clone no longer says that the token is missing

When a fork or a subagent's session starts without a repository's token, its machine looks for the clone in `/workspace`. When that look itself fails, for example because it takes too long, the session's `repository_unavailable` error now says what failed. It names the missing token only when the clone is not there.

Config changes: none.
