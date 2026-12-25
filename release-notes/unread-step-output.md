# A run waits for a step output it cannot read

A step output over 2 KiB is kept in storage. When a run goes on and such an output cannot be read, the run tries again after about 30 seconds. If the output stays unreadable, the run fails with `workflow_output_unavailable` and names the step.

An output that was erased or is no longer kept stops a run only at a step that reads it. The run then fails with `workflow_output_erased` and names the erased step. A `code` step is given the output of every earlier step, so it counts as reading all of them. A later step is never given an empty value in place of an output.

Deleting the delivery of a finished run also erases its stored step outputs, however the run ended.

Config changes: none
