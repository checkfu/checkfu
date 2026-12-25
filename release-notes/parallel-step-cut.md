# An interrupted parallel step runs each branch once

A run that is interrupted while it starts the branches of a `parallel` step starts each branch once, with the results of the steps before it, and goes on when all of them have ended. A branch that has already ended is not started again, and a resumed run whose branch had not begun starts it.

Config changes: none
