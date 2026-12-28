# Check for missing Agent profiles before copying a workflow

When an Automation needs a named Agent profile, `checkfu apply` now flags
a missing profile before creating resources in a new workspace. Previously it
could save the Agent and Environment before failing on the Automation. If
your key cannot list profiles, the API still checks the name when saving.

Config changes: none
