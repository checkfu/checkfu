# Repository URLs may end in .git or /

A repository of a session, an automation, a channel or a coding task takes the address that GitHub's clone button or your browser gives. `https://github.com/acme/api.git` and `https://github.com/acme/api/` are stored and returned as `https://github.com/acme/api`, so `checkfu apply` finds nothing to change afterwards.

Breaking: a `checkout` whose branch name starts with `refs/heads/` answers 400 when a session starts, when a channel is created, and when an automation is created or its agent, resources or steps change. Git adds that part itself, so such a clone always failed. Use the branch's name, such as `main`.

Config changes: none
