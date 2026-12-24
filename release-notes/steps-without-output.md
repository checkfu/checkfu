# A workflow refuses a reference to an output that never exists

`wait`, `approve`, `if` and `decide` steps have no output. `{{nodes.<id>.output}}` naming one of them was accepted and rendered as empty text. Creating or updating the workflow, and `checkfu apply`, now refuse it and point to `{{nodes.<id>.answer}}`, the exit the step took. Automations that are already saved keep running.

Config changes: none
