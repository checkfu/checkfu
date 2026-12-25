# See which role a credential has

`GET /v1/auth/verify` now also answers `role` (`owner`, `admin`, `member` or `viewer`): the role that the workspace member behind the credential has at that moment. It is left out for the root key and for a key that belongs to no member. A key's own scopes can still allow less than the role.

Config changes: none.
