# The release before this one can open this release's data

Schema changes now only add, and a database written by a newer release opens in an older one down to a compatibility floor, so a rollback finds its data. A step that removes or renames something is a marked contract step, shipped a release after the code stopped reading it. Releases up to 0.0.6 still refuse a newer database; this holds from the release after them.

Config changes: none
