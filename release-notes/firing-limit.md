# The limits page no longer promises 60 automation firings per minute

Nothing enforced that limit. The limit that applies is 50 unfinished runs per automation, and the limits page now says so.

Breaking: the unused SDK constant `MAX_AUTOMATION_FIRINGS_PER_MINUTE` is gone. Use `MAX_AUTOMATION_INFLIGHT_RUNS`.

Config changes: none
