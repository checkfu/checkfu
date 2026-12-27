# Keep a project’s warning threshold when raising a budget

If a project sets a $40 warning on a $50 budget and raises the limit to $500, `checkfu apply` now keeps the $40 warning. Previously the API moved it to $400 and the command failed after saving the change. Omitting the warning still selects the default for the new limit.

Config changes: none
