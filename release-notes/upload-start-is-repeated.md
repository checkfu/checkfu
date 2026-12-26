# An upload in parts survives a failure of its first request

When the request that starts an upload in parts got no answer, a `408` or a `5xx`, the upload failed, although the parts that follow were already sent again. The start is now sent again too:

- by `client.files.upload` in the Python client, and in the TypeScript client for a file over 16 MiB, up to the client's `max_retries` / `maxRetries`. A direct call of `create_upload` / `createUpload` does the same.
- by `checkfu files upload` for a file over 16 MiB, up to three more times, also after a `429`. The command also repeats the request that completes the upload.

A start whose answer was lost leaves an upload without a file, which the server removes by itself. The MCP tool `files_createUpload` is now marked idempotent for the same reason.

Config changes: none.
