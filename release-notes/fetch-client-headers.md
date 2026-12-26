# The fetch client checks its headers when it is created

`createFetchClient` from `@checkfu/sdk/fetch` checks the `headers` it is given, and throws an `Error` when they cannot be sent.

Config changes: none.
