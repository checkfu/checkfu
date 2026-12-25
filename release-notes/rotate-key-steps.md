# When to remove an old vault encryption key

The guide to rotating vault encryption keys now says when the old key can go: once a whole sweep of `checkfu custody rewrap` reports `0` updated and `0` locked. The command's message about locked secrets names both reasons for one: a part of the stage still runs the previous deploy, for up to 24 hours, or no configured key opens it.

Config changes: none
