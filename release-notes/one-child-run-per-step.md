# Start one child run per step when a parent run is interrupted

A workflow run that was interrupted just after it started a child automation started a second one when it continued, and the first child's work and cost were spent for nothing. It now finds the child it started and waits for it.

Config changes: none
