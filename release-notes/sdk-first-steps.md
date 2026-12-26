# Clearer first steps with the TypeScript SDK

- `files.upload` without a `body`, or with text as `body` and no `filename`, now says what is missing or what to pass instead. It failed with `Cannot use 'in' operator to search for 'path'` before.
- The `headers` of `createFetchClient` have their type also in a project without the DOM library, such as a Node.js server. There TypeScript took any value, or reported that `HeadersInit` was missing.
- The SDK's README names the arguments of `vaults.credentials.archive` in the right order, and its Worker and Effect examples are complete.

Config changes: none
