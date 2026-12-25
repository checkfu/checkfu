# Eval runs finish when the decision model is busy

- An eval run whose rubric or script grader could not be asked when its last case settled now asks again by itself for up to an hour, waiting longer each time. It then completes and sends `eval_run.completed` without anyone reading the run. Cases that already have their grades are not asked about again.
- A question the decision model refuses, such as a rubric with an unknown `model`, fails its grader with the reason, so the run completes.
- After a rollback to v0.0.9, a run that was still asking stays `running` until someone reads it. Its session keeps trying the waiting item, with waits that grow to one hour, and deleting that session can wait up to about 35 minutes.

Config changes: none.
