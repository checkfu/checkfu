# Channel files set `agent_updates`

A channel file takes `agent_updates: follow` or `agent_updates: keep`, and `checkfu apply` changes it on the live channel without replacing it. A file that leaves it out changes nothing on a channel that exists, and a channel it creates follows its Agent's version.

`checkfu export` writes the setting of each channel. Where `checkfu apply` and `checkfu channels add` describe a channel, they also say why a conversation could not move to its Agent's current version.

Config changes: none.
