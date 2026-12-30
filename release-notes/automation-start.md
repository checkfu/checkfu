# Automation runs keep their place after a lost reply

If Checkfu stored a run but lost the confirmation, another run could start above the Automation's concurrency limit. Checkfu now checks whether the run exists before it frees the slot.

Config changes: none.
