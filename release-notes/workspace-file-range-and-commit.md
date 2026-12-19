# A workspace file downloads by range, and reads at an earlier commit

`GET /v1/sessions/{session_id}/workspace/files/raw` answers a saved file's bytes of any size, whole or by one HTTP byte range (206, 416 outside the file, ETag as the file's sha256, If-Range, If-None-Match). The JSON read and the download both take `at_commit` to read a file as it was at a commit of the session's workspace; a commit outside it answers 404. A file over 1 MiB still answers 400 on the JSON read, and its message names the download.

Config changes: none
