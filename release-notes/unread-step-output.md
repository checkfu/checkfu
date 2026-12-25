# A run waits for a step output it cannot read

A step output over 2 KiB is kept in storage. When a run goes on and such an output cannot be read, the run tries again after about 30 seconds. If the output stays unreadable, the run fails with `workflow_output_unavailable` and names the step. If the output was erased or is no longer kept, the run fails at once with `workflow_output_erased` and names the step. A later step is never given an empty value in its place.

Config changes: none
