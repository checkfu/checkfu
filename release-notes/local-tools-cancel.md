# Local tool runs respect cancellation while waiting for credentials

The Promise SDK now passes the caller’s abort signal to the event lookup, prompt submission, and HTTP tool result submission. Cancellation during credential lookup prevents the pending request from being sent. It cannot undo a request already sent.

Config changes: none
