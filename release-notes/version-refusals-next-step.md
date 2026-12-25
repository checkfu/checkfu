# A refused version or model says what to do next

- A change to an agent or an environment sent with an old `version` still answers 409. The message now names the current version and says to read the resource and send that version. When the resource changed while the request ran, it says to read it and try again.
- A model that the harness does not support still answers 400. The message now says that `GET /v1/models` lists the models you can use, as it does for an unknown model.

Each message keeps its first sentence. Status codes and error codes are the same.

Config changes: none.
