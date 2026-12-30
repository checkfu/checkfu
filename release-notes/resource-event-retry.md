# Retrying a saved upload or Artifact recovers its missing event

If sending `file.created`, `artifact.created` or `artifact.version_added` fails after Checkfu saves the change, repeat the same request. Reuse the idempotency key for a direct upload or Artifact creation, the upload ID and digest for multipart completion, or the original base version for a version write. Checkfu retries the pending event with its original ID and time. After publication succeeds, further repeats send nothing. The API also retries a pending version event before committing the next version. This applies to writes made after the upgrade while the resource still exists and the version request is still current.

Config changes: none
