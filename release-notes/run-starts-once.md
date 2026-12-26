# A run whose start fails is tried again, and starts once

- Cron: when the start of a run fails, Checkfu tries the same run again after one minute, then less often, up to every 15 minutes, until the next scheduled time. The run keeps its original `scheduled_at`. The next scheduled time still fires, whether or not the late run started.
- One-time schedule: a run whose start failed is tried again. Before, the Automation paused without ever having run.
- Polling: a poll that started a run, but did not hear back or could not save its cursor, finds that run the next time. It does not start a second one for the same items.
- Resume: two requests to resume the same failed run, such as a double click or a client's retry, start one run, and the later request answers with it.

A start that was cut off before its run existed no longer holds one of the Automation's run slots for good. An Automation at capacity checks its older runs every five minutes and frees the slots of runs that never started or have ended.

A repeated run, rerun or resume whose first request is still starting the run, or was cut off, answers `429` with `Retry-After`. Send it again after that time: a start that was cut off is started again after five minutes. Before, the answer could name a run that did not exist.

Config changes: none
