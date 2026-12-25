# Three TypeScript examples in the docs corrected

The Sessions page no longer passes an environment variable that may be unset as `environment_id`. The bot guide says that its in-memory `lastSeq` map must be stored with the thread. The guide for building on your users' accounts looks for a sender's identity on every page of the list, not only the first.

Config changes: none
