# Refusals are easier to read

The dashboard shows the field that the API refused on a line of its own. It used to run on from the message, as in "Expected an https:// URL of an MCP server at auth.scope.targets[0]".

A credential's `allowed_hosts` entry that is not a host name, such as a full address, is now refused with "Expected a host name, optionally with a port, such as api.github.com". The message began in the middle of the sentence.

Config changes: none.
