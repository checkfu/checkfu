# A self-hosted machine started from an image of a used one gets a name of its own

`checkfu runner --image` can use an image made from a container a session ran in. Such an image holds the old machine's name. The runner now gives each container an id of its own, `CHECKFU_MACHINE_ID`, and a machine reads only the name kept under its id. A session whose machine was replaced is told so, and its memory stores keep what they had. Upgrade the CLI on the runner's host to get this.

Config changes: none
