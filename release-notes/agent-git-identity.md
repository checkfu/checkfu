# An agent can commit as its own git identity

An agent takes `git_identity: { name, email }` on create and update (null clears it), kept in each agent version and in agent files. Its sessions' commits carry that author and committer; an agent without one commits as Checkfu <agent@checkfu.com>, as before. Checkfu's own workspace saves keep Checkfu's identity.

Config changes: none
