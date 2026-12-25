# A dropped message's run ID stays its own

When a message waits an hour for a running slot and is dropped, the run ID it was given is not used for a later message in the Session. Reading that run answers `404`. As after a message is taken back, turn numbers can then skip one. Turn 1 is the exception: the first message that runs in a Session always gets it.

Config changes: none.
