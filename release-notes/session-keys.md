# Create or fetch a session by your own key

`POST /v1/sessions` takes a `key`, such as a customer or thread ID. The first create with a key makes the session, and a later create with the same key returns it; set `if_exists` to `fail` to refuse instead. `GET /v1/sessions?key=` finds the session, and the session shows its `key`.

Config changes: none
