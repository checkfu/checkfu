# Give forks only the imported messages visible at the selected event

A fork partway through an imported conversation could send later messages to the model. Checkfu now rebuilds the starting context from the events copied into the fork. Long consecutive messages from the same speaker also keep their newest text within the history budget.

Config changes: none
