# A failed turn is shown as failed, not "failed after retries"

The Dashboard's session and automation run pages say a turn "failed". Before, they said it "failed after retries" even when the model provider refused the first request and nothing was retried. The API's `retries_exhausted` stop reason is unchanged.

Config changes: none
