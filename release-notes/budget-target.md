# A budget needs an agent or session that exists

Creating a budget with a mistyped `scope_resource_id` succeeded, and that budget could never count anything or block a run. It now returns 404 and names the ID. An ID from another workspace gets the same answer. Existing budgets are unchanged.

Config changes: none
