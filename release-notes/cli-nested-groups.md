# The CLI points to a resource's nested commands

`checkfu webhooks --help` now lists `webhooks:deliveries` under "Related commands", and so does every other resource with nested commands. `checkfu webhooks deliveries` and `checkfu webhooks redeliver` answer with the command to type, such as "Did you mean checkfu webhooks:deliveries redeliver?". Before, they only said that the subcommand was unknown.

Config changes: none
