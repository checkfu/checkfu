# `checkfu export` says what it leaves out

After a full export, one line on stderr names the kinds that are not written: Artifacts, Files, Eval Sets, Goals and incoming integrations. References to them keep the IDs of the exported workspace, so replace those before you apply the files to another one. `--include` prints no such line.

Config changes: none
