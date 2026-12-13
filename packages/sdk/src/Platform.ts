import { VERSION } from "./generated/Version.ts"
import { isJsonObject } from "./JsonParse.ts"
import type { JsonValue } from "./JsonParse.ts"

interface RuntimeGlobals {
	readonly Bun?: { readonly version?: string | undefined } | undefined
	readonly Deno?:
		| {
				readonly version?: { readonly deno?: string | undefined } | undefined
				readonly build?: { readonly os?: string | undefined; readonly arch?: string | undefined }
		  }
		| undefined
	readonly process?:
		| {
				readonly platform?: string | undefined
				readonly arch?: string | undefined
				readonly versions?: { readonly node?: string | undefined } | undefined
		  }
		| undefined
	readonly navigator?: { readonly userAgent?: string | undefined } | undefined
	readonly window?: unknown
	readonly document?: unknown
}

// Reads a string at a path through the globals, such as Deno.version.deno.
const text = (value: unknown, ...path: ReadonlyArray<string>): string | undefined => {
	let found: JsonValue | undefined = isJsonObject(value) ? value : undefined
	for (const key of path) {
		found = isJsonObject(found) ? found[key] : undefined
	}
	return typeof found === "string" ? found : undefined
}

const readGlobals = (): RuntimeGlobals => {
	const globals: unknown = globalThis
	return {
		Bun: { version: text(globals, "Bun", "version") },
		Deno: {
			version: { deno: text(globals, "Deno", "version", "deno") },
			build: {
				os: text(globals, "Deno", "build", "os"),
				arch: text(globals, "Deno", "build", "arch"),
			},
		},
		process: {
			platform: text(globals, "process", "platform"),
			arch: text(globals, "process", "arch"),
			versions: { node: text(globals, "process", "versions", "node") },
		},
		navigator: { userAgent: text(globals, "navigator", "userAgent") },
		window: isJsonObject(globals) ? globals["window"] : undefined,
		document: isJsonObject(globals) ? globals["document"] : undefined,
	}
}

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
