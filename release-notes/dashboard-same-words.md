# Clearer words in the Dashboard for resumed runs, failing routes, run times and a full workspace

- A run that went on from a failed step now says **Resumed from** and, while it is being queued, **Resuming…**. Both said "recovery" beside a button named **Resume**.
- In the workflow editor, **Insert on route** now says "Fail run" for an error exit without a next step on every step that fails the run there. Steps that read or save a File, Memory or Artifact, transforms, and parallel steps said "End workflow".
- The pages of an Automation without a schedule, and of its runs, show times in your own time zone, as the rest of the Dashboard does. They showed UTC. An Automation with a cron schedule keeps showing times in the schedule's zone, and a one-time run in UTC.
- **New session** in a workspace that already runs as many sessions as it may now says to start the session again when another one goes idle. It showed advice for API callers.

Config changes: none.
