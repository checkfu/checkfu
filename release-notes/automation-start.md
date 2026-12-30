# Automation runs keep their revision and concurrency slot

If Checkfu stored a run but lost the confirmation, another run could start above the Automation's concurrency limit. Checkfu now checks whether the run exists before it frees the slot.

Publishing an edit while a run started could mix the old workflow with the new prompt and revision number. The run now reads its settings together from one revision.

Config changes: none.
