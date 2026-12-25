# List pages load fewer records

`GET /v1/sessions/{session_id}/outputs/history` reads the files of a whole page in one step instead of one by one. So do the latest outputs, a task's artifacts and the files mounted in a session. `GET /v1/sessions` with `metadata` stops loading sessions once the page is full, where it used to load up to 100 for any `limit`.

Config changes: none
