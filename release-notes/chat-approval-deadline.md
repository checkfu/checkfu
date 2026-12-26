# An approval request in a chat says until when it can be answered

A request with **Approve** and **Deny** buttons now says until when it can be answered, such as "Answer by 27 Dec, 14:32 UTC." That is 24 hours after the message, or earlier when the Agent has a shorter `requires_action_timeout_seconds`. On channels without buttons the notice names the time only when the Agent has such a limit.

Config changes: none.
