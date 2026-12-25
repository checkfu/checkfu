# The refusal of a private host says how to permit it

When an environment with `unrestricted` networking refuses a local or private host, the `403` now says what permits it: `limited` networking with every host the environment needs in `allowed_hosts`. Adding only the private host there blocks all others.

Config changes: none.
