# Retry failed background process checks

A failed process check could wake a session with a message that the machine had stopped. The session now retries inconclusive checks. The process tools also report failed list, stop and write requests instead of claiming an empty list or a successful action.

Config changes: none.
