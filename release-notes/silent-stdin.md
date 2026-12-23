# The CLI says when it is waiting for stdin

A command whose flags were missing or invalid waited for the rest of the request on stdin. When stdin was a pipe that stayed open and sent nothing, as in many background jobs, CI steps and agent shells, the command hung with no output. After two seconds it now writes to stderr that it is waiting for JSON or YAML, and what is wrong with the flags. It still accepts a slow pipe.

Config changes: none
