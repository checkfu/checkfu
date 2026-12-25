# One audit record for one webhook change

Two requests that pause, resume or update a webhook at the same moment now add one `webhook.updated` record for one change, with the state that change found.

Config changes: none.
