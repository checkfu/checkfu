# Usage of a deleted Session

Deleting a Session stops its turn and erases its content at once. A model call that was running then is recorded in the workspace's usage: with its price when the price arrives within 15 minutes, otherwise as a request without a price. The budget of the run that started the Session counts it too.

A call stopped after it was sent usually has no price. As with any request without a price, a blocking budget can then refuse further calls with `budget_unavailable` until its period ends. To continue sooner, raise its `hard_limit`, or pause or archive the budget.

A workspace that is being deleted waits for these records: about 15 minutes, or a little longer, when a model call was running.

Config changes: none.
