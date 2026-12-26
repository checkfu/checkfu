# The OpenAPI document is a quarter of its size

`/openapi.json` went from 7.1 MB to 1.9 MB. A resource, input or error body that several operations share is now written once under `components` and referred to with `$ref`, under the name the TypeScript SDK exports it by, such as `SessionResource`; an error answer is named after its type, such as `NotFoundError`. The operations and their fields are the same, and so are the SDKs, the CLI and the MCP tools.

Breaking: `/openapi.json`, also shipped as `@checkfu/sdk/openapi.json`, holds a `$ref` where it held a whole body or error answer. A program that reads it must follow each `$ref` into `components.schemas` and `components.responses`. A client you generate from it gets the shared type names, such as `SessionResource`, in place of names made from an operation: generate it again and rename those types in your code.

Config changes: none
