# Artifact file downloads take a range and answer 304

`GET /v1/artifacts/{artifact_id}/versions/{version}/content` now works like a file download. Its ETag is the file's sha256. One `Range` answers 206 with `Content-Range`, a range outside the file answers 416, a matching `If-None-Match` answers 304, and `If-Range` falls back to the whole file when its validator does not match. The download is saved under the file's own name. File, artifact and session workspace downloads share this logic.

Config changes: none.
