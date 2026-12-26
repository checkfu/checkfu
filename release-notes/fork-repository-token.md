# A fork without a repository's token says so at once

A fork, and a subagent's session, starts without the tokens of its source. Its first turn now keeps the clone that is already in `/workspace` and does not wait for a token. A repository that was not cloned yet is reported at once, with the call that sets its token. Set the token with `sessions.resources.update` and send the next message.

Adding anything but a file to an existing session says that other resources are given at creation, and `checkfu files upload` names the longest file name it takes.

Config changes: none
