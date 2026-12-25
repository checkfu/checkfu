// The default entry must load nothing outside this package at runtime: no effect, no other package,
// no Node built-in. This lists every module Node resolves while importing an entry.
import { deepEqual, ok } from "node:assert/strict"
import { execFileSync } from "node:child_process"

const sourceRoot = new URL("../src/", import.meta.url).href

const runtimeModules = (entry) => {
	const script = `
import { registerHooks } from "node:module"
const seen = new Set()
registerHooks({
	resolve(specifier, context, nextResolve) {
		const resolved = nextResolve(specifier, context)
		seen.add(resolved.url)
		return resolved
	},
})
await import(${JSON.stringify(new URL(entry, sourceRoot).href)})
process.stdout.write(JSON.stringify([...seen]))
`
	return JSON.parse(
		execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
			encoding: "utf8",
			timeout: 30_000,
		}),
	)
}

const promiseModules = runtimeModules("index.ts")
ok(
	promiseModules.some((url) => url.endsWith("/src/Checkfu.ts")),
	"index.ts did not load Checkfu.ts",
)
deepEqual(
	promiseModules.filter((url) => !url.startsWith(sourceRoot)),
	[],
	"@checkfu/sdk loads modules from outside packages/sdk/src",
)

// A channel bridge is a small receiver: its helpers must run from an install of the SDK alone.
deepEqual(
	runtimeModules("ChannelBridge.ts").filter((url) => !url.startsWith(sourceRoot)),
	[],
	"@checkfu/sdk/ChannelBridge loads modules from outside packages/sdk/src",
)

// The same listing sees a package import, so the check above is not vacuous.
ok(
	runtimeModules("Effect.ts").some((url) => url.includes("/node_modules/effect/")),
	"The module listing did not see the Effect entry load effect",
)
