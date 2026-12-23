# `checkfu apply` suggests the field you meant

A misspelled field in a project file or in JSON on stdin now reads `Unknown field "modle". Did you mean "model"?`, as the API already did. Before, it read `Expected no excess property`. Applying a file from another project now names the current project and says to run `checkfu apply` from the other folder.

Config changes: none
