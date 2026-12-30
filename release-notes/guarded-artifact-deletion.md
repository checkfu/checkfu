# Guard Artifact deletion against concurrent saves

Use `checkfu artifacts delete-if-version --artifact-id <id> --expected-version <version>` or `client.artifacts.deleteIfVersion(id, { expected_version: version })` to remove all versions only if the latest version is still the one you reviewed. A newer save returns 409 and keeps every version intact. The existing delete command still removes every version without checking the latest version number.

Config changes: none
