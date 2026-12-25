# Memory changes are saved, or named, before a machine sleeps

When the files under `/mnt/memory` cannot be read or the store does not answer as a Session's machine goes to sleep, the machine stays up and tries again after a minute, twice at most. A failing store so costs at most about two more minutes of machine time. After the third failed try the machine sleeps. A change that was not saved then, or that the store refused, is named in the result of the Session's next command that gives one.

When the workspace save at the end of an interrupted turn runs out of time, it is now tried again, as it is for any other turn.

Config changes: none
