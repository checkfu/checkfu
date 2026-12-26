# Large events read in full in any script

A `system.message` and a tool result of up to 100,000 characters read in full in the Session's event list and event stream, also in scripts that take several bytes a character. This includes events stored before this release. A fork counts the system messages it keeps in characters toward the limit of 100,000.

Config changes: none.
