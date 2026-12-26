# A repository that cannot be cloned says why and what to do

The message that the agent gets from git, and that the Session's `repository_unavailable` error carries, now names the cause and the next step:

- The repository needs a token and the session has none, or the token does not cover it.
- GitHub refused a Vault credential: the message names the credential.
- The branch, commit or pull request in `checkout` does not exist. A session keeps its checkout, so this needs a new session, unless the branch is created later.

Config changes: none
