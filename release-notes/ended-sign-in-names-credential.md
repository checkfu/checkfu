# The error of an ended sign-in names the credential

When a tool call or a tool list cannot use a credential because its sign-in has ended, the error now names the MCP server or `openapi_toolset` and the ID of the credential, and says what to do: reconnect it in its vault, sign in again from a connect link, or replace its tokens. MCP servers and APIs use the same words. The agent, the session's events, the Dashboard and `checkfu sessions connect` show the same text.

Config changes: none.
