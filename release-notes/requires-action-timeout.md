# Let a waiting tool call give up after a set time

An agent takes `requires_action_timeout_seconds` (60 to 2592000). A tool confirmation or custom tool result nobody answers within that time no longer holds the session: the call does not run, the model is told nobody answered, and the turn goes on. An answer that arrives later is refused, and a chat approval pressed later is told the request was already answered.

Config changes: none
