# The SDK and the CLI name a header they cannot send

- The TypeScript SDK checks the API key and header values before it sends a request, and names the header it cannot send. This holds for the Promise and the Effect client, for a key function and for `defaultHeaders`.
- `createFetchClient` from `@checkfu/sdk/fetch` checks its `headers` when it is created, and throws an `Error`.
- The CLI names the header when the API key or the workspace cannot be sent, and exits `2`, the code for invalid arguments or configuration. A stream of events does so too.

Breaking: in the TypeScript SDK, a call whose API key or header cannot be sent fails with `CheckfuConfigError` and is not retried, where it failed with `APIConnectionError`. Catch `CheckfuConfigError` where you handle a wrong key or header. In the Effect client, the `cause` of an `APIConnectionError` is the network's own error, as in the Promise client, where it was an `HttpClientError`: change code that reads that `cause`.

Config changes: none.
