# Provider failures are named by the provider's own error type

A failed model request is named a billing error or a rate limit by the error type or code the provider sent, when it sent one. A rate limit whose message mentions plans or billing is retried as a rate limit. The words of a message decide only when the provider names no type, and a billing word inside a name the message quotes, such as a tool called `billing_lookup`, does not count.

A provider's `retry-after-ms` header and a fractional `Retry-After` are honoured when a failed request is retried.

Config changes: none.
