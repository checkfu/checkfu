# The CLI names the right command for `get`, `show`, `ls`, `edit` and `rm`

`checkfu webhooks get` suggested `test`, and `checkfu agents show` suggested nothing. The usual verbs of other tools now get the matching command, such as `Did you mean checkfu webhooks retrieve?`. The command still exits with a usage error and does nothing.

Config changes: none
