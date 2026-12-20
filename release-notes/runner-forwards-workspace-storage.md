# The runner forwards a machine's workspace storage calls to Checkfu

A self-hosted runner's proxy now forwards a session machine's requests to `http://checkfu-storage.internal` to that session's workspace storage, through the runner relay with the runner key, the way it forwards `http://checkfu-relay.internal`. Only a session's machine can make them, and a path with `..`, an encoded traversal or `//` is refused with `400`.

Config changes: none.
