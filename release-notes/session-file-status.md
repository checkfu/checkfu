# A Session's mounted File says when it is gone

A `file` resource on a Session (in `GET /v1/sessions/{id}`, the resource list and a single resource) now carries `file_status`: `"available"`, or `"deleted"` once the File was deleted or its lifetime ended. Before, the resource kept its `file_id` and mount path with nothing to show the File had been removed, and opening it gave a 404. Older answers without the field decode as `"available"`.

Config changes: none.
