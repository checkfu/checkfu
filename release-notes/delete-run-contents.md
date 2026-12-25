# Deleting a run's delivery removes everything the run was given and made

Deleting the delivery of a finished run removes its trigger body, step outputs of any size, result, batch items, answers to waits and error messages, in the run and in its inline branches. The run keeps its steps with their exits, times, output sizes and checksums, tokens, costs and error types.

A finished run without a delivery can be deleted in the same way when it has an output or a result. If a delete is interrupted, send it again: it finishes what is left. For a run deleted earlier, send the delete again. A child run can be deleted once the run that started it has finished.

Runs started from this one, such as a rerun, a resumed run or a child run, keep what was copied into them and have their own delete. Sessions that the run opened keep their messages.

For a run started with an `Idempotency-Key`, a digest of the input is kept, so the same request still answers with the same run.

Breaking: deleting a run's delivery now also removes the run's result, small step outputs, batch items, answers to waits and error messages. Read what you need before you delete. For a child run, the delete answers 409 until the run that started it has finished.

Config changes: none
