# Connecting a service again replaces its credential

A person who opens a connect link for a service their vault already holds replaces that credential. It keeps its ID, name and metadata, and takes the new secret together with how it is sent and refreshed. This holds for a pasted key and for a sign-in, also after the workspace's OAuth client for the service has changed. Running sessions use the new secret at their next call. An approval that was waiting for the earlier secret is refused, as after every replacement, because the new one may belong to another account.

A connect link looks for an active credential with the same type and the same targets. When the vault holds several, none is replaced: the page answers `409` and names them, so all but one can be archived.

The answer to a call whose sign-in has ended now names the connect link next to the API as a way to repair it.

A key and a sign-in are different types, so connecting with the other one still adds a second credential. Creating a credential through the API is unchanged and always adds one.

Config changes: none.
