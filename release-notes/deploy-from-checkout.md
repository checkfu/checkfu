# Deploy a checkout into a stage, journaled

`checkfu deploy --stage NAME --from-checkout DIR` deploys a Checkfu checkout into a stage the installed CLI manages, through the same journaled deploy as a release. The stage's journal records the checkout's revision and image and marks the entry patched, and the deploy refuses to start when a pending apply from another revision is unfinished, when the journal cannot be written, or when the checkout does not hold the revision the stage runs.

Config changes: none
