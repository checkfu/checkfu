# `checkfu apply` names the fields that were edited outside the project

When a resource was changed elsewhere since the last apply, the error lists the fields where the file and the deployment differ. Before, it said only "Remote configuration changed", and the fields appeared only in a dry run.

Config changes: none
