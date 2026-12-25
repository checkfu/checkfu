# A one-time run waits for a paused workspace

A one-time Automation run that comes due while its workspace is paused now starts once, within 15 minutes after the workspace resumes. Until then the Automation shows the time of the next try. Cron firings that come due during a pause are skipped, as before.

Config changes: none
