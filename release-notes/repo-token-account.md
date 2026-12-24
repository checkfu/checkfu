# A mounted repository's token cannot change its GitHub account

A request from a session that would change the token's own GitHub account (`PATCH /user`) is refused for every repository mount. Before, a `read_write` mount forwarded it with the token.

The repository guide said the token never reaches other repositories. That holds for `git` and REST, not for GraphQL, whose requests can reach anything the token can. The guide now says so and recommends a fine-grained token limited to the one repository.

Config changes: none
