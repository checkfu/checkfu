import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { VERSION } from "./generated/Version.ts"

const OptionalString = Schema.optional(Schema.String)

const RuntimeGlobals = Schema.Struct({
	Bun: Schema.optional(Schema.Struct({ version: OptionalString })),
	Deno: Schema.optional(
		Schema.Struct({
			version: Schema.optional(Schema.Struct({ deno: OptionalString })),
			build: Schema.optional(Schema.Struct({ os: OptionalString, arch: OptionalString })),
		}),
	),
	process: Schema.optional(
		Schema.Struct({
			platform: OptionalString,
			arch: OptionalString,
			versions: Schema.optional(Schema.Struct({ node: OptionalString })),
		}),
	),
	navigator: Schema.optional(Schema.Struct({ userAgent: OptionalString })),
	window: Schema.optional(Schema.Unknown),
	document: Schema.optional(Schema.Unknown),
})

type RuntimeGlobals = typeof RuntimeGlobals.Type

const readGlobals = (): RuntimeGlobals =>
	Option.getOrElse(Schema.decodeOption(RuntimeGlobals)(globalThis), () => ({}))

const isBrowserGlobals = (globals: RuntimeGlobals): boolean =>
	globals.window !== undefined && globals.document !== undefined

/** True when the code runs in a web page, where an API key would be visible to anyone using it. */
export const isBrowser = (): boolean => isBrowserGlobals(readGlobals())

const OS_NAMES = new Map([
	["android", "Android"],
	["darwin", "MacOS"],
	["freebsd", "FreeBSD"],
	["ios", "iOS"],
	["linux", "Linux"],
	["openbsd", "OpenBSD"],
	["win32", "Windows"],
	["windows", "Windows"],
])

const ARCH_NAMES = new Map([
	["aarch64", "arm64"],
	["arm", "arm"],
	["arm64", "arm64"],
	["ia32", "x32"],
	["x32", "x32"],
	["x64", "x64"],
	["x86_64", "x64"],
])

const named = (names: ReadonlyMap<string, string>, value: string | undefined): string =>
	value === undefined ? "unknown" : (names.get(value) ?? `other:${value}`)

const runtimeOf = (globals: RuntimeGlobals) => {
	if (globals.Bun?.version !== undefined) {
		return { runtime: "bun", version: globals.Bun.version }
	}
	if (globals.Deno?.version?.deno !== undefined) {
		return { runtime: "deno", version: globals.Deno.version.deno }
	}
	if (globals.navigator?.userAgent === "Cloudflare-Workers") {
		return { runtime: "workerd", version: "unknown" }
	}
	if (globals.process?.versions?.node !== undefined) {
		return { runtime: "node", version: globals.process.versions.node }
	}
	if (isBrowserGlobals(globals)) {
		return { runtime: "browser", version: "unknown" }
	}
	return { runtime: "unknown", version: "unknown" }
}

/** Headers that identify the SDK and the platform it runs on. Browsers keep their own User-Agent. */
export const platformHeaders = () => {
	const globals = readGlobals()
	const { runtime, version } = runtimeOf(globals)
	return {
		...(isBrowserGlobals(globals) ? {} : { "user-agent": `Checkfu/JS ${VERSION}` }),
		"x-checkfu-lang": "js",
		"x-checkfu-package-version": VERSION,
		"x-checkfu-os": named(OS_NAMES, globals.process?.platform ?? globals.Deno?.build?.os),
		"x-checkfu-arch": named(ARCH_NAMES, globals.process?.arch ?? globals.Deno?.build?.arch),
		"x-checkfu-runtime": runtime,
		"x-checkfu-runtime-version": version,
	}
}
