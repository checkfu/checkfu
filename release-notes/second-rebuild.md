# Learn that an Environment is already being rebuilt

Asking for a rebuild while one runs returned `503` with "Could not rebuild the environment". It now returns `409` and says since when the rebuild runs and where to read its result. The rebuild itself goes on. In the Dashboard the same message stands on the Environment page.

Breaking: `POST /v1/environments/{environment_id}/rebuild` answers 409 while a rebuild runs, where it answered 503. Do not send it again after a 409: read the Environment until that rebuild has ended.

Config changes: none
