# The API description names every answer to a refused body and the type of a download

`openapi.json` now lists 415 for `POST /v1/decisions` and for the runner's lease, heartbeat and result routes, and 413 for `POST /v1/decisions`. These routes already gave those answers.

File, Artifact and workspace downloads are described with the media type `*/*`, because each file is sent with its own `Content-Type`. They were described as `application/octet-stream` only.

Config changes: none.
