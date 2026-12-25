# `checkfu run` says that the turn goes on when you stop waiting

When the connection drops while `checkfu run` waits, or you press Ctrl-C, the command now says that the prompt may still be running and which command shows its run. Before, a dropped connection named only the request that failed, and Ctrl-C printed nothing.

Config changes: none
