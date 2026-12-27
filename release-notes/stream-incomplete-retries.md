# Bound retries when a stream closes mid-event

A keepalive followed by an incomplete event no longer resets the reconnect limit. Python also counts replay-only connections against the limit.

Config changes: none
