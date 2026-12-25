# The TypeScript SDK's main entry is 40% smaller

`SDK_OPERATION_BINDINGS`, a table of every operation that the client itself does not use, is no longer exported from `@checkfu/sdk`. Import it from `@checkfu/sdk/effect`, which already had it. The main entry goes from about 255 KB to 147 KB minified.

Breaking: `import { SDK_OPERATION_BINDINGS } from "@checkfu/sdk"` fails. Import it from `@checkfu/sdk/effect`.

Config changes: none
