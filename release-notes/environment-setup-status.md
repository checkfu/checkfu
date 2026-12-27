# Show build status only for the setup it describes

Changing or removing an Environment's setup now clears the previous build
status while the dashboard checks the new version. A failed refresh could
previously leave the old setup's Ready badge on the new version. Renaming
the Environment still keeps its build status.

Config changes: none
