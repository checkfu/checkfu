# Honor the reconnect limit after an event stream stalls

The TypeScript and Python clients now count read timeouts against the reconnect limit when a stream sends a keepalive but makes no progress. When retries run out, the error tells you how to resume from the last event, if available.

Config changes: none.
