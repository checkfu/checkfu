# A turn that uses no tools leaves a sleeping machine asleep

After every turn Checkfu lists `/mnt/session/outputs` to save new files. When the Session's machine was asleep, listing them started it again, even after a turn that only talked, and it then stayed up for its whole idle time. Checkfu now keeps the list the machine had when it went to sleep and uses that. The turn still reports the same output files, and the next command starts the machine as before.

Changing a Session's model no longer touches its machine either. It used to save the workspace first, which the end of the last turn had already done.

Config changes: none.
