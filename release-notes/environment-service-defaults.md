# Environment services have defaults, and an update that changes nothing keeps the version

`ready.timeout_seconds` and `restart` of a service in `config.services` may now be left out. They default to `30` and `on_failure`. The Environment is saved and answered with the values used. Until now both were required, so saved Environments already hold their own values and do not change.

`POST /v1/environments/{environment_id}` with values that are already saved, or with none, now answers the Environment as it is. Its `version` and `updated_at` stay, and no `environment.updated` event is sent.

Breaking: an `environment.updated` event no longer follows an update that changes nothing. Do not wait for one after such a request.

Config changes: none.
