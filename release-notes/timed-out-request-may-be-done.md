# More failures say when a request may have been done

"It may have been done: look before you repeat it." now also follows a request that writes when:

- it timed out in a TypeScript client,
- an earlier attempt got no clear answer and the last one could not connect, in a TypeScript client,
- the CLI got a 502, a 504 or another unexpected 5xx answer except 503, where it said "try again" before.

The Python client's note about a change that may have been made now also appears when only an earlier attempt got no clear answer.

A call that passed its own idempotency key to a TypeScript client does not get the sentence: repeating it with that key is safe.

Config changes: none.
