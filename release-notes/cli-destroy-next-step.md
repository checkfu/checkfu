# `checkfu destroy` says what to do when it stops part-way

A destroy that failed ended with "Destroy did not finish." and nothing else. It now says that part of the stage may remain and prints the command that removes the rest: `checkfu destroy --stage <name>` again. The deployment record and the saved connection are kept until a destroy succeeds, as before.

Config changes: none
