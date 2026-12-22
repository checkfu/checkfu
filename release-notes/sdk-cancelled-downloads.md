# Interrupted downloads reject with an error

The Promise SDK now rejects downloads interrupted by cancellation, a timeout, or client shutdown. Files, Artifact versions, and Session workspace downloads no longer return incomplete bytes as a successful result.

Config changes: none
