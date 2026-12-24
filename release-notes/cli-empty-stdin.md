# A CLI command that needs no input no longer waits on an idle stdin

In a script or CI job where stdin is an open pipe with nothing in it, a command such as `checkfu sessions fork --session-id "$SESSION_ID"` waited forever. When no field is required and none was given, it now waits two seconds for piped input, says that none arrived, and sends the request.

Config changes: none
