# An error of a container command names the command, not its values

When a self-hosted runner cannot run Docker for a session's command, its error now names the Docker command and the container. The command's arguments and the values of its variables are left out.

Config changes: none.
