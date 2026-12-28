# Stop multipart uploads when a local file changes

Python checks the open file’s size and modification time before sending each part. If either changes, reopen the file before retrying.

Config changes: none
