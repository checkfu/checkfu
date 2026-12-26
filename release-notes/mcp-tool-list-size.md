# Keep the MCP tool list under 6 KB

The MCP tool `delegate_task` no longer carries the API's pattern and full text for `repository`. The argument is described as `https://github.com/<owner>/<repository>`, and the API checks the address as before. An address it does not take is refused by the API, and no task starts.

Config changes: none.
