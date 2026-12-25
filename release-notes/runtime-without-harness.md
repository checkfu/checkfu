# Select a session's model without a harness

`POST /v1/sessions/{id}/runtime` takes the model alone. `harness` was required and had one value, `pi`. It is gone.

Breaking: release 0.0.9 refuses this request without `harness`, and this release refuses it with one. Remove the field when you upgrade the server.

Config changes: none.
