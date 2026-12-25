# A consolidation request cut off half-way counts in the spend

When a `consolidate` step is interrupted while the model works, the request is sent again after the run is picked up, and the first one counts as a request at an unknown price, as it does for a `model` step. A run or workspace with a blocking budget therefore stops at such a request, because its spend is no longer known. A request whose usage was stored before the interruption keeps its price, for both steps, and leaves the budgets open. A request that a budget refused is not counted.

Config changes: none
