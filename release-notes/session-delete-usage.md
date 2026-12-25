# Usage of a deleted Session

Deleting a Session stops its turn and erases its content at once. A model call that was running then is recorded in the workspace's usage: with its price when the price arrives within 15 minutes, otherwise as a request without a price. The budget of the run that started the Session counts it too.

A workspace that is being deleted waits for these records, up to 15 minutes when a model call was running.

Config changes: none.
