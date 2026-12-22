# Python clients select a Workspace

Set `workspace` on either client to target a Workspace, including for Session streams.

Config changes: Python now honors `CHECKFU_WORKSPACE` when the constructor omits the Workspace ID. Check any existing value before upgrading. Unset it to keep using the default Workspace.
