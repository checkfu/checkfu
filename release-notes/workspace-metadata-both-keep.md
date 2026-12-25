# Two metadata changes to a workspace at once are both kept

When two requests change different metadata keys of a workspace at the same moment, both changes are kept. If the metadata keeps changing while a request is handled, it answers 409 and changes nothing: read the workspace and send the request again.

Config changes: none.
