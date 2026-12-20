# An eval set can grade replies with a rubric the decision model answers, or with a script

Two grader types are new. `rubric` asks the decision model whether the reply meets a yes-or-no rubric, given the case's input, expected text and reply. It passes at a yes probability of 0.5 or more. `code` runs a script in the workflow sandbox: it reads `trigger.input`, `trigger.expected` and `trigger.reply`, and returns true or `{ passed, reason }`. A settled case is graded once, and its grades are kept with the run. A decision model that is busy is asked again on the next read, and a refusal that will not pass fails the grader with its reason.

Config changes: none
