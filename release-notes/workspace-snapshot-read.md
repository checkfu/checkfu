# Workspace downloads keep the file version they started with

If another save changes a workspace file during a read, the returned bytes now match the SHA-256 in the response. Range downloads also keep the version identified by their ETag.

Config changes: none.
