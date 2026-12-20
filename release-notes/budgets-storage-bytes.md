# Budgets can watch stored bytes

A budget's `metric` can be `storage_bytes`, the bytes a workspace stores in files, artifacts and memories. It applies to the whole workspace (`scope_kind` `workspace`) and only alerts (`action` `alert`); a request for another scope or for `block` answers 400. The daily storage count sets the budget's `spent_units` to the latest count, not a sum, and a workspace that stores more than the soft or hard limit raises `budget.threshold_reached` or `budget.exceeded` once for each window and limit. The webhook goes out with the workspace's next usage settlement.

Config changes: none
