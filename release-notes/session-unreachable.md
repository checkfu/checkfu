# A turn waits for its session instead of failing

Before each model request, a turn asks its session whether it may send it. When the session could not be reached at that moment, for example during a restart, the turn failed with `model_request_failed_error`, as if the provider had failed. The turn now waits and asks again. Such a turn can keep running for up to about four minutes longer; it stops at once when it is interrupted or reaches its time limit.

If the session stays out of reach, the error type of the failed turn changes from `model_request_failed_error` to `harness_unavailable`, and the message says that the request was not sent.

Breaking: a turn that fails because its session stays out of reach has the error type `harness_unavailable`, where it had `model_request_failed_error`. A webhook, script or filter that looks for the old type to find these failures has to look for both.

Config changes: none.
