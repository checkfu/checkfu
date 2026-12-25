# Choosing a model is one step for the Session

`POST /v1/sessions/{session_id}/runtime` is checked and applied by the Session in one step. A turn that starts while the request is on its way keeps the model it started with, and the request is answered with 409.

The model is checked first: a model the Session cannot use is answered with 400 whatever the Session is doing.

A first turn that starts just after another model was chosen streams its live text from the model it runs on.

Config changes: none.
