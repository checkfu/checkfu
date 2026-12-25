# `checkfu sessions connect` follows a message that another client moves

`checkfu sessions connect` with piped input waits for the turn that answers each message. When another client hands a waiting message to the running turn, the command now waits for that turn. When another client takes the message back, it stops waiting, says which turn did not run and exits with `1`.

Config changes: none.
