# `checkfu apply` names Agents whose model retires

When a provider has named the day it stops serving a model, `checkfu apply` and `checkfu apply --dry-run` write one line to standard error for each Agent file that names the model, as its model or as a fallback: the file, the model, the day and the model to use instead. The plan and the exit code stay the same.

An Agent on `workspace-default` or `workspace-fast` gets no line, because its model is the workspace's setting.

Config changes: none.
