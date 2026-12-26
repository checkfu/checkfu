# An OAuth client says why its last sign-in failed

`last_sign_in_failure` on an OAuth client holds the reason and the time of the last failed connect page sign-in: `authorization_refused`, `token_refused`, `service_unavailable` or `unusable_answer`. It is `null` after a sign-in succeeds or after the client's ID, secret, settings or scopes are updated.

Config changes: none
