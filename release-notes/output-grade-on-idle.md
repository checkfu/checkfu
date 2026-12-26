# The event that ends a turn says whether the reply matched its schema

For a run with an `output_schema`, the `session.status_idle` event that ends its turn now has `output_grade`: `status` (`valid` or `invalid`), `attempts` and `errors`, the same as on the run. A client that follows the event stream no longer has to read the run to learn that a reply did not match.

The field is left out when the run had no `output_schema` or ended without a reply, and on events recorded before the upgrade.

Config changes: none
