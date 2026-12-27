# Automation answers expire at the displayed deadline

An approval or signal submitted at or after its deadline now returns HTTP 409 even if the timeout alarm is delayed. The run keeps its timeout path. You can still cancel a waiting run. The Dashboard marks each expired approval on the run page and leaves other branches available to answer.

Config changes: none.
