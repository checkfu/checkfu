# A turn waits for its session instead of failing

Before each model request, a turn asks its session whether it may send it. When the session could not be reached at that moment, for example during a restart, the turn failed with `model_request_failed_error`, as if the provider had failed. The turn now waits and asks again for a few minutes. If the session stays out of reach, the turn fails with `harness_unavailable`, and the message says that the request was not sent.

Config changes: none.
