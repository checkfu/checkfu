# An automation run starts with everything it needs

An automation run is now stored in one step with its deadline, its automation version and, when it resumes a failed run, the outputs of the earlier steps. A start that is interrupted after that continues with all of them. A run that never received them is not carried out: it fails with `recovery_exhausted`.

Config changes: none
