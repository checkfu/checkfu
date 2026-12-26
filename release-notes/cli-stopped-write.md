# Ctrl-C on a CLI write says that it may have been done

When you stop a `checkfu` command while the server has not fully answered a request that creates or changes something, the command says on stderr which request it was, that it may have been done, and to look before you repeat it. The exit code stays 130. Stopped reads say nothing. `run` and `sessions connect` keep the message they already had.

Config changes: none
