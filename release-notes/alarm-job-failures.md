# Failed background jobs are logged and counted

A Durable Object job that fails (a Session cleanup, a schedule, a usage delivery, a byte purge) now writes an `Alarm job failed` log line and an `alarm_job_failed` metric with the object, the job, the attempt and whether it is retrying, stuck or dropped. Before, the error was only stored inside the object and the job retried without a trace. A failed attempt to resume an automation run is reported the same way.

The repository Worker now also writes to the metrics dataset.

Config changes: none
