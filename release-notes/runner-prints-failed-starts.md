# A self-hosted runner prints each machine it could not start

When `docker run` of a session's machine fails, `checkfu runner` now writes "Could not start the machine of session <id>: <docker's message>" to its terminal. Before, it printed nothing and the reason reached only the server's log.

Config changes: none.
