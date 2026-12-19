# Session token routes answer browsers on other origins

The routes a session token can call now answer a browser's preflight with `204` and carry `Access-Control-Allow-Origin: *` on their responses. These are the event list, stream and send, runs, and actions routes; the set is read from the API's own session token annotations. A page on another origin can now use a `ses_tok_` token directly. No credentials are allowed: the token is the only credential. Other routes send no CORS headers, as before.

Config changes: none.
