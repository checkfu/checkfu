# Check machine and browser settings before applying a project

`checkfu apply` now flags incompatible Environment settings in the preview.
Previously the API could reject a machine, remote browser, or browser host list
after the CLI had already saved other project files.

Config changes: none
