# A script's machine time no longer counts calls that ran side by side twice

A code mode script that ran several workspace calls at once reported the sum of their times on its result: four calls of 1.5 seconds in `Promise.all` said 6 seconds. That sum counted against `machine_ms` budgets. The result now says at most the time from the first call's start to the last call's end. Calls that run one after another report the same as before.

Config changes: none.
