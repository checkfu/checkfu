# Keep large uploads on one open file

When a build replaces a file during `checkfu files upload`, the CLI now finishes sending the original file. Previously, a file over 16 MiB could contain parts of both versions. If the open file changes size or its modification time changes during a read, the CLI stops the multipart upload and asks you to retry.

Config changes: none.
