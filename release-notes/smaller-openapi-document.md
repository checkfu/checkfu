# The OpenAPI document is a quarter of its size

`/openapi.json` went from 7.1 MB to 1.9 MB. A resource, input or error body that several operations share is now written once under `components` and referred to with `$ref`, under the name the TypeScript SDK exports it by, such as `SessionResource`; an error answer is named after its type, such as `NotFoundError`. The operations and their fields are the same, and so are the SDKs, the CLI and the MCP tools. A tool that reads the document has to follow references, in `components.responses` as well. If you generate your own client from it, some types that had a name made from their operation now have the shared one.

Config changes: none
