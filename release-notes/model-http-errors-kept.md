# A failed model request keeps the provider's own error, and a 404 is tried once more

When a provider answered a model request with an error and its client then sent the request again, Checkfu refused the second send so nothing could be billed twice, and that refusal replaced the provider's error: the turn ended with "Connection error." and the status of the first answer, and nothing said why the provider refused. The turn now ends with the provider's own text. Checkfu also logs each failed provider answer at WARN with its status, its error type, its message and its request id, redacted. A provider's 404 is now tried once more, after the usual short wait, for a session whose model already answered; a 404 on a session that never was answered still ends the turn.

Config changes: none
