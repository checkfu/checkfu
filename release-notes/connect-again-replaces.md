# Connecting a service again replaces its credential

A person who opens a connect link for a service their vault already holds replaces that credential. It keeps its ID, name and metadata, and takes the new secret together with how it is sent and refreshed. This holds for a pasted key and for a sign-in, also after the workspace's OAuth client for the service has changed. Running sessions use the new secret at their next call. An approval that was waiting for the earlier secret is refused, as after every replacement, because the new one may belong to another account.

A credential saved through a connect link, or from the catalog through the API, now keeps the service and the kind of key it is for. A link replaces only a credential of the same service and kind. Google Calendar and Google Drive share an address and stay two credentials, and so do the two kinds of Slack token.

- A key entered by hand, or saved before this version, is not replaced by a pasted key: a second credential is added. An equal sign-in saved before this version is replaced when no other catalog service has its address.
- Google services share their address, so signing in again to a Google service connected before this version adds a second credential. Choose the new one in each workflow step that names the earlier one, then archive the earlier one.
- When the vault holds several credentials that could be replaced, none is. The page answers `409` and names them, so all but one can be archived.
- When a chat channel replies with the credential, it is neither replaced nor doubled. The page answers `409`: update the credential itself, or connect into another vault.

When a sign-in from a connect link has ended, the answer to a call now names the link, next to the API, as a way to renew it.

Creating a credential through the API is unchanged and always adds one.

Config changes: none.
