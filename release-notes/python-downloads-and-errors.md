# The Python client downloads what an agent made, and says what was wrong with a request

New: `client.artifacts.versions.download(artifact_id, version, params={"file": ...})` and `client.sessions.workspace.download(session_id, params={"path": ...})` return a file's bytes.

- The text of a `400` now also says what a field takes, such as `Expected a whole number from 1 to 100 at limit`.
- A query parameter that is `None` is left out. It was sent as an empty value and refused.
- `client.files.upload` takes any buffer, such as a `bytearray`, and refuses text or an open file before it creates an upload.
- An `APIError` can be pickled and copied, so one raised in a worker process reaches the caller.

Config changes: none.
