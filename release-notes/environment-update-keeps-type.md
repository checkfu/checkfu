# An environment update may leave out config.type

`POST /v1/environments/{id}` no longer needs `config.type` inside `config`. The type is fixed when the environment is created, so a networking-only or setup-only update now keeps the saved type. Sending a type that differs from the saved one is still refused.

Config changes: none
