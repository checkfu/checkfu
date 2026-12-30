# Parallel branches keep their Sessions progress

When two inline branches read Sessions at the same time, the next Automation run now starts each read where that branch left off. Previously one branch could overwrite the other's progress and cause a later run to process the same Sessions again.

Config changes: none
