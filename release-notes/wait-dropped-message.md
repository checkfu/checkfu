# `sessions wait` fails when the message was dropped

`checkfu sessions wait` exits with 1 and prints the reason when the session's last message was dropped after an hour in the queue for a running slot. Once a later message starts a turn, it reports that run again.

Config changes: none.
