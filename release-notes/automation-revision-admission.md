# Recheck Automation revisions before starting a run

An edit during platform event delivery now makes Checkfu recheck the trigger before starting a run. When publication races a manual run or rerun, Checkfu returns HTTP 409 so you can review the current workflow and retry. This prevents a retry from skipping completed batch indexes in a changed workflow. A request that already started a run still returns its original receipt when retried with the same key.

Config changes: none
