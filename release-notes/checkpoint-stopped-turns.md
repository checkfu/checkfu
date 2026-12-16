# A stopped turn saves its files too

A hosted session's files were saved at the end of a turn that finished, after each command, and when its machine slept. A turn that ended in a failure or at its spending limit saved nothing at its end, so the files its tools wrote did not show in the session's files, put-back or fork until the machine slept. Such a turn now saves at its end by the same rule as one that finished.

Config changes: none
