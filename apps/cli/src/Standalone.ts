import { realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

declare const CHECKFU_STANDALONE: boolean | undefined

export const isStandalone: boolean = typeof CHECKFU_STANDALONE === "boolean" && CHECKFU_STANDALONE

export const checkoutRoot: string = isStandalone
	? fileURLToPath(new URL("../../../", pathToFileURL(process.execPath)))
	: fileURLToPath(new URL("../../../", import.meta.url))

const physicalPath = (path: string): string | undefined => {
	try {
		return realpathSync(path)
	} catch {
		return undefined
	}
}

export const startupRefusal = (
	execArgv: ReadonlyArray<string>,
	cwd: string,
	options?: {
		readonly standalone?: boolean
		readonly checkout?: string
		readonly env?: Readonly<Record<string, string | undefined>>
	},
): string | undefined => {
	if (options?.standalone ?? isStandalone) {
		return undefined
	}
	const pinnedBunfig = physicalPath(
		join(options?.checkout ?? checkoutRoot, "apps", "cli", "bunfig.toml"),
	)
	const isPinnedConfig = (arg: string) =>
		pinnedBunfig !== undefined &&
		arg.startsWith("--config=") &&
		physicalPath(resolve(cwd, arg.slice("--config=".length))) === pinnedBunfig
	const pinned =
		execArgv.length === 2 && execArgv.includes("--no-env-file") && execArgv.some(isPinnedConfig)
	if (pinned) {
		return undefined
	}
	const usage =
		"Run the CLI with `bun checkfu` from the Checkfu checkout, which starts Bun with `--no-env-file` and the CLI's own bunfig and nothing else. From any other directory, build the standalone binary with `bun run checkfu:build` and call it by its path."
	const unexpected = execArgv.filter((arg) => arg !== "--no-env-file" && !isPinnedConfig(arg))
	if (unexpected.length === 0) {
		return usage
	}
	const bunOptions = (options?.env ?? process.env)["BUN_OPTIONS"]?.trim() ?? ""
	const flags = unexpected.map((arg) => `\`${arg}\``).join(" ")
	return bunOptions === ""
		? `Bun was started with ${flags}, which the CLI does not accept. ${usage}`
		: `Bun was started with ${flags}, which the CLI does not accept; BUN_OPTIONS is set to \`${bunOptions}\`, which adds flags to every Bun start. Clear it for this command with \`BUN_OPTIONS= bun ...\` or run \`unset BUN_OPTIONS\`. ${usage}`
}
