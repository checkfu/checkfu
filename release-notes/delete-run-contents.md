# Deleting a run's delivery removes everything the run was given and made

Deleting the delivery of a finished run removes its trigger body, step outputs of any size, result, batch items, answers to waits and error messages, in the run and in its inline branches. The run keeps its steps with their exits, times, output sizes and checksums, tokens, costs and error types.

A finished run without a delivery can be deleted in the same way when it has an output or a result. If a delete is interrupted, send it again: it finishes what is left. A child run can be deleted once the run that started it has taken its result.

Runs started from this one, such as a rerun, a resumed run or a child run, keep their own copies and have their own delete.

Config changes: none
