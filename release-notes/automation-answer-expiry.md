# Automation answers expire at the displayed deadline

An approval or signal submitted at or after its deadline now returns HTTP 409 even if the timeout alarm is delayed. The run keeps its timeout path. You can still cancel a waiting run.

Config changes: none.
