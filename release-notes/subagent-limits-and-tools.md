# Subagents asked for together keep to their limit

When one answer or one script called `subagent_start` several times at once, more subagents than `max_concurrent` could run, and a Session could start more than 64. The starts of a Session now happen one after another, so each is counted before the next. Other tool calls still run side by side.

Breaking: a subagent that is a copy of its parent's Agent no longer gets that Agent's custom tools without a `url`. No app reads the subagent's Session, so such a call waited for an answer that never came. If your app did answer these calls in the subagent's Session, give the tool a `url`. A listed Agent with such a tool was already refused.

Config changes: none
