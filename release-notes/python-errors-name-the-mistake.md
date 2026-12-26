# Python errors name four more mistakes

The Python client says what to pass instead when it is given the wrong thing:

- `client.files.upload` with text or an open file: `Pass the file's content as bytes, not str`.
- `verify_webhook` with a body that a framework has already parsed, or with text: `Pass the request's body as the bytes that were received, not dict`.
- `client.pages` with a list's answer: `Pass the list method itself, such as client.agents.list, and not its answer`.
- A group the client does not have, such as `client.memoryStores`: the error lists the groups there are.

The first three stay a `TypeError` and the last an `AttributeError`. `verify_webhook` now also takes a `memoryview`.

Config changes: none.
