# Read why a request was refused from `error.code`

In the TypeScript SDK, every API error has `code`, such as `idempotency_key_reused`, in the Promise client and in the Effect client. It is `undefined` when the API sent none and when no answer came.

A code that the API added after your version of the SDK now arrives as it was sent, also in the errors of `@checkfu/sdk/fetch`. The SDK left it out before. Its type is `ApiErrorCode`: your editor suggests the known codes, and any other text is accepted.

Breaking: `error.body.error.code` and the `code` of a `CheckfuFetchError` can be a code outside `ErrorCode`. TypeScript no longer counts a `switch` over the known codes as complete, and refuses to assign the value to an `ErrorCode`. Add a `default` branch, or use the type `ApiErrorCode`.

Config changes: none
