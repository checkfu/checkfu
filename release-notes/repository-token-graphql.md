# A mounted repository's token changes that repository's work, and nothing else, through GraphQL

A read-write mount's token runs GraphQL queries, and the mutations that work on code, issues, pull requests, discussions and checks, such as `createPullRequest`, `addComment` and `createCommitOnBranch`. GitHub changes that need more, such as creating a repository or editing a project, need a GitHub credential in a Vault.

Breaking: any other GraphQL mutation sent with a mounted repository's token answers 403 and names the mutation. To run one, mount the repository without a token and give the session a Vault credential for GitHub. A GraphQL request of a read-write mount can hold up to 10 MiB. Git, REST and read-only mounts are unchanged.

GraphQL names objects by ID, not by repository, so a token that covers several repositories can still reach them all. Mount with a token limited to the one repository.

Config changes: none
