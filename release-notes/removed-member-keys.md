# Archive a removed member's keys and name why a call is refused

Removing a member, or leaving them out of a directory sync, now also archives the keys that belong to that member, so `checkfu api-keys list` and the Dashboard no longer show them as active. Keys without that `member_id` are not touched. The archived keys appear with `include_archived`. The keys of members removed before this version stay listed as active, although every request with them is refused; archive them with `checkfu api-keys archive`.

A `403` for a missing scope now names one cause: the member's role, the key's own scopes, or the access given to an app.

Config changes: none.
