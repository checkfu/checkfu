# The CLI refuses a wrong flag at once, also while a stdin pipe stays open

A command that can read a body from stdin now checks its flags first. When a flag has a value the API cannot take, such as an unknown webhook event type, the command ends with exit code 2 and names the field, whether or not anything arrives on stdin. A script or agent that keeps the pipe open gets the error immediately.

When the flags are right but not a complete request, the command still reads the rest from stdin, and says after two seconds what it is waiting for.

Config changes: none.
