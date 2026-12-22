# Workspace budgets recover after an unpriced request

If Checkfu retries usage delivery, a request with an unknown price still blocks every Session covered by the workspace spend limit. Once delivery finishes, raising the limit or starting a new budget period lets those Sessions continue. A Session's own spend limit still applies.

Config changes: none
