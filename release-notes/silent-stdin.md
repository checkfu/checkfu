# The CLI says when it is waiting for stdin

A command whose flags are not a complete request waits for the rest of the request on stdin. Before, when stdin was a pipe that stayed open and sent nothing, as in many background jobs, CI steps and agent shells, the command hung with no output. After two seconds it now writes to stderr that it is waiting for JSON or YAML, and what the flags lack. It still accepts a slow pipe. A flag with a value the API cannot take ends the command at once instead.

Config changes: none
