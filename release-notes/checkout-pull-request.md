# Start a Session from a pull request

A `github_repository` resource takes `checkout: {"type": "pull_request", "number": 12}`. The repository is cloned with the pull request's newest commit on a local branch named `pull/12`, also when the pull request comes from a fork. Before, a client had to look up the head commit itself and check that out with no branch. The app's repository form has a "Pull request" choice and accepts a pasted pull request link.

`GET /v1/capabilities` lists `checkout_pull_request` on servers that have this.

Config changes: none.
