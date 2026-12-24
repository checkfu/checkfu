# Object logs carry the workspace, session or run, and the request's trace

Every line logged by a Session, its workspace machine, a Workspace's tenant object, an Automation or an Automation run now has `session_id`, `workspace_id`, `automation_id` or `automation_run_id`. Before, about one line in ten did, and some spelled it `sessionId`.

A line logged while answering a request also has `trace_id`, and the API's own lines have it beside `request_id`. To follow one request, find its `request_id`, then search for that line's `trace_id`. Alarms and background work have the ids and no trace.

Config changes: none.
