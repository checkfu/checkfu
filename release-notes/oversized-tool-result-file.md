# A read-only tool result over the limit is saved to a file

When `read`, `ls`, `find`, `grep` or another read-only workspace tool returns more than one call can hold, the whole result is now saved under `/workspace/.checkfu/tool-results/<turn>/<task>/<tool>.txt`. Before, the result was replaced with "ask for less" and lost. The call answers with the file's path, how to ask for less, and the start of the result, so the agent can read the rest a page at a time. A failed call over the limit is still refused as before.

Config changes: none
