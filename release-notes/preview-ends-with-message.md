# A live preview ends with the message it led to

With `event_deltas[]`, a session's event stream sends nothing more of a preview after the finished `agent.message` or `agent.thinking` event with the same ID. Before, a last `event_delta` could arrive after it.

Config changes: none
