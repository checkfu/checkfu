# Link to a new session without naming an Agent version

`/sessions/new?agent=ID` now opens session setup with that Agent chosen at its current version. Before, the link was refused as not specifying a valid Agent version. A link that names a version still uses exactly that version, and one that names an invalid version is still refused.

Config changes: none.
