# See a subagent's turns in its parent's trace

A turn that `subagent_start` or `subagent_message` starts now belongs to the trace of the turn that called it: its root span is a child of that tool call's span. Export both Sessions' turns and a tracing tool shows the whole run as one tree. The subagent's opening `user.message` event carries that `traceparent`.

Config changes: none.
