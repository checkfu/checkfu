# A scheduled run whose start failed is tried again

When the start of a cron run fails, for example because storage is unavailable for a moment, Checkfu tries the same run again after one minute, then less often, up to every 15 minutes, until the next scheduled time. The run keeps its original `scheduled_at`. The next scheduled time still fires, whether or not the late run started. An Automation that fires every minute goes on with its next minute.

Config changes: none
