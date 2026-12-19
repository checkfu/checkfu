# A refused repository token is named when a clone fails

When GitHub refuses a mounted repository's token, for example because an installation token expired, the clone or fetch now fails with "GitHub refused the repository token for owner/repo (401). Replace it with sessions.resources.update and run the turn again." Before, git said "could not read Username for 'https://github.com'". The `repository_unavailable` session error carries the new text.

Config changes: none.
