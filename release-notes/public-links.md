# Links use the deployment's own address

Connect links, download links, invitation links, OAuth redirect addresses and links to files sent to a channel are built from the deployment's domain, `CHECKFU_API_DOMAIN`, when it is set. Before, they were built from the address of the request, so one made through the MCP server led nowhere. Without a domain, the MCP server now calls the API at its public address, so links made through it work there too.

An OAuth client's `redirect_uri` changes if you read it at another address than the domain. Check that the address registered with the service is the one shown now.

Config changes: with `CHECKFU_API_DOMAIN` set, read each OAuth client's `redirect_uri` after the deploy and register it with the service if it changed.
