# Start an Automation once for all the files a turn saves

Automations accept `session.outputs_recorded` as a platform trigger. It starts one run for each turn that saved a new or changed file, after all of that turn's files are saved. `file.created` still starts one run for each file. To move an Automation from one run for each file to one for each turn, replace the trigger.

Every turn that saves a file, in any Session of the workspace, starts a run of each active Automation on this trigger, except the one whose work the turn is. A run whose workflow uses a model is paid for each time. To limit the cost, set a budget with `action: "block"`.

When saving a turn's files is cut off, for example by a timeout, the turn starts no run. `file.created` is still sent for each file that was saved.

The run reads the turn's files from `trigger.body.files`, each with its `id` and `path`. The list holds at most 50 files, as many as an `each` step takes, and fewer when their paths are very long. `trigger.body.file_count` counts all of them, and `trigger.body.files_truncated` is true when the list leaves some out. `trigger.body.turn` names the turn, and `trigger.body.resource.id` the Session.

A `file.created`, `artifact.created` or `artifact.version_added` event of something a Session saved now also carries `trigger.body.session_id` and `trigger.body.turn`.

An Automation does not start from the files its own Sessions save. The `session.outputs_recorded` webhook is unchanged: it is sent for every turn, also one that saved nothing.

Upgrade the SDK, CLI and MCP server before you use the new trigger. Earlier versions refuse it.

Config changes: none.
