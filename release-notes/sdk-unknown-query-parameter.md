# The TypeScript client refuses a query parameter the operation does not take

A Promise client method such as `client.sessions.list({ agnet_id })` left the misspelled filter out and listed everything. It now rejects with `BadRequestError` before sending: "sessions.list takes no query parameter agnet_id. It takes page, limit, …". A name whose value is `undefined` or `null` is still left out.

Breaking: the TypeScript SDK's Promise client refuses a query parameter that the operation does not take. JavaScript callers, and TypeScript callers that pass a wider object than the method's parameter type, get `BadRequestError` (status 400, no request ID) where the extra name was ignored. Remove or correct the name. To send a parameter this SDK version does not know, call `client.request({ method, path, query })`.

Config changes: none
