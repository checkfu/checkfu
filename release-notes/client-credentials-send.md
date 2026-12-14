# Call an API with an OAuth client ID and secret

A credential's send rule can now be `client_credentials`: give `token_url`, and optionally `scopes`, `audience` and `client_auth`, and store the token as `client_id:client_secret`. Each call carries an access token earned at the token address and kept until it expires. Catalog credentials for airbyte, crowdstrike, culture-amp, hotjar, jamf, microsoft-teams and spotify now take the client ID and secret this way and no longer a pasted access token. A `jwt_bearer` rule's `token_url` must now be on a public host.

Config changes: none
