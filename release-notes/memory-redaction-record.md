# A memory store rebuilds its record of redactions from its history

The first time the versions of a memory store are read after the update, the store takes its redactions from its own history and writes its record of them again where the two differ. Every version that was redacted stays redacted, with its reason.

Config changes: none
