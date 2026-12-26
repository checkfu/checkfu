# Read the log of a failed setup when the Environment has short variables

The log of a failed setup build replaces the values of the Environment's variables with `[redacted]`. With `CI: "1"` that replaced every 1 in the log. Values shorter than 6 characters now stay as they are. Longer values are still replaced, and one that contains another is replaced whole.

The end of a failed setup's output that the agent gets hides the values of the Environment's variables, as the log does.

Config changes: none
