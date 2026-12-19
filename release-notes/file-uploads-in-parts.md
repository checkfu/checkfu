# Upload files of up to 500 MiB in parts

Start an upload with `POST /v1/files/uploads`, send each 8 MiB part with `PUT /v1/files/{file_id}/parts/{n}` in any order and again after a failure, and finish with `POST /v1/files/{file_id}/complete` and the file's SHA-256. `GET /v1/files/{file_id}/upload` lists the parts received, to resume. An upload not completed within 24 hours is removed.

Config changes: the artifact bucket gains a lifecycle rule that aborts multipart uploads under `files/` after one day.
