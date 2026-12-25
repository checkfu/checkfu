# A change to a session keeps what its turns store

`POST /v1/sessions/{session_id}` sends only the settings it changes, and the session adds them to what it holds at that moment. A turn that ends while the request runs stays part of the conversation, and the spend limit, output schema and checks of a run that waits stay in force. This holds for a new title, credentials, a spend limit and a move to another Agent version.

A move of an ended session answers with the same error as every other request to one, which says what to do next.

While a deploy is under way, a request that changes credentials or the spend limit of a session still on the older release answers that the session is updating. Send it again.

Config changes: none.
