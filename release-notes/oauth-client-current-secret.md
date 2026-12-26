# Sign-ins use the OAuth client's current secret

When a service refuses an OAuth client while Checkfu refreshes a person's sign-in, Checkfu asks once more with the secret the workspace's OAuth client for that service holds now, and keeps that secret for the sign-in. After you change a client's secret at the service, update it with `POST /v1/oauth_clients/{oauth_client_id}`: people who signed in earlier stay signed in.

The secret is sent only to the service's own token address, and only for a sign-in with the same `client_id`. A refused client, a server error or a lost connection does not end a sign-in; Checkfu tries again later.

Config changes: none
