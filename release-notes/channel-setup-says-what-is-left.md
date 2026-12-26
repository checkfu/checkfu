# Setting up a channel says only what is left to do

`checkfu channels add`, `checkfu channels finish` and `checkfu apply` ask you to copy a bot token again only when the service refused it. When the service could not be reached, or Checkfu could not store the token, they show that message alone: the token may be right, so run the command again with it.

To tell the two apart, `POST /v1/vaults/{vault_id}/catalog_credentials` answers a refused token with the new error code `credential_refused` (`ERROR_CODES.credentialRefused` in the SDK). Its status stays `400`. A command line newer than its server does not get the code, and shows the message alone.

After `checkfu channels finish`, and after `checkfu channels add` finishes a channel, the steps at the service say which app they are for: an app made from the channel's manifest has nothing left, and an app made by hand has the listed steps.

Config changes: none
