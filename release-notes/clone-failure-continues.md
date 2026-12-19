# A repository that fails to clone no longer fails the turn

A mounted GitHub repository that could not be cloned failed the whole turn before its first model call, so one unreachable repository among several, or a passing GitHub error, cost the turn. Now the turn runs without that mount. The agent is told which mount is missing and why. The Session's events carry a `session.error` of type `repository_unavailable`, with the new `resource_id` field naming the mount and `retry_status` `retrying`. The next turn tries the clone again.

Config changes: none
