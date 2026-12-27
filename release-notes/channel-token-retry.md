# Retry saving a channel token after a lost response

If the Dashboard loses the reply while saving a bot token for a pending channel, submitting the same token again on that page reuses the original request key. A changed token or a confirmed refusal starts a new attempt.

Config changes: none
