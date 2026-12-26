# Clearer errors in the TypeScript SDK

`webhooks.unwrap` and `webhooks.verifySignature` say so when they get a body that was already parsed, for example by `express.json()`, or an `ArrayBuffer`. They fail with a `CheckfuConfigError` that asks for the body as it was received. A parsed body gave `RangeError: offset is out of bounds`, and an `ArrayBuffer` looked like a wrong signature.

`files.upload` says what to pass instead of text, a request on a closed client says that the client was closed, and an HTTP error without a body reads `HTTP 500 (GET https://…)`.

Config changes: none
