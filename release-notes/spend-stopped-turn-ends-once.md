# Turns stopped by a spend limit always end

A turn that a spend limit or budget stops now stays `running` until its ending is written, and then becomes `idle` with `budget_reached`. Before, the session showed `idle` at once. A restart, a new message or an approval request at that moment could lose the turn's reply, usage and `session.status_idle` event, or leave the session refusing every message. A message sent before the ending waits in the queue. Tools requested by the reply that crossed the limit no longer run. Sessions already left in either state recover when they next wake or receive a message.

Config changes: none
