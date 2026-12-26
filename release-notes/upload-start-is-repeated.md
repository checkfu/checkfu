# An upload in parts survives a failure of its first request

`client.files.upload` in the Python client, and in the TypeScript client for a file over 16 MiB, failed when the request that starts the upload got no answer, a `408` or a `5xx`. The parts that follow were already sent again. The start is now sent again too, up to the client's `max_retries` / `maxRetries`, and so is a direct call of `create_upload` / `createUpload`. A start whose answer was lost leaves an upload without a file, which the server removes by itself.

The MCP tool `files_createUpload` is now marked idempotent for the same reason. `checkfu files upload` does not repeat the start yet.

Config changes: none.
