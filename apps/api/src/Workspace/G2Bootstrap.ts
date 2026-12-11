import * as Effect from "effect/Effect"
import { buildNativeMcpConfigs } from "../Connection/McpProxy.ts"
import type { NativeMcpProxyEndpoint } from "../Connection/McpProxy.ts"
import { SANDBOX_TURN_TIMEOUT_MS } from "../Sandbox/Sandboxes.ts"
import type { Sandbox, SandboxError } from "../Sandbox/Sandboxes.ts"
import {
	WORKSPACE_AGENT_CONTROL_DIR,
	WORKSPACE_AGENT_UID,
	WORKSPACE_AGENT_UNIX_USER,
} from "./WorkspaceAgentBridge.ts"

export { WORKSPACE_AGENT_CONTROL_DIR, WORKSPACE_AGENT_UID, WORKSPACE_AGENT_UNIX_USER }

export type G2NativeHarness = "claude-code" | "codex" | "grok-build" | "antigravity"

export const G2_NATIVE_HARNESSES: ReadonlyArray<G2NativeHarness> = [
	"claude-code",
	"codex",
	"grok-build",
	"antigravity",
]

export const HARNESS_UNIX_USER = "harness"
export const HARNESS_HOME_DIR = "/home/harness"
export const AGENT_UNIX_USER = "agent"
export const HARNESS_SOCKET_DIR = "/run/checkfu-harness"
export const NATIVE_HARNESS_STATE_DIR = "/var/lib/checkfu-harness/state"
export const G2_WORKSPACE_DIR = "/workspace"
export const G2_TURN_TIMEOUT_MS = SANDBOX_TURN_TIMEOUT_MS

const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

export interface G2SkillSource {
	readonly name: string
	readonly content: string
	readonly files?: ReadonlyArray<{
		readonly relativePath: string
		readonly content: string | Uint8Array
	}>
}

export interface G2PlannedSkillFile {
	readonly path: string
	readonly content: string | Uint8Array
}

/**
 * User-level skill directory outside `/workspace` so mounted skills never pollute repository
 * `git status` and work with runtimes that require real files (no symlinks).
 */
export const g2SkillDirectory = (harness: G2NativeHarness): string => {
	switch (harness) {
		case "claude-code":
			return `${HARNESS_HOME_DIR}/.claude/skills`
		case "codex":
			return `${HARNESS_HOME_DIR}/.codex/skills`
		case "grok-build":
			return `${HARNESS_HOME_DIR}/.grok/skills`
		case "antigravity":
			return `${HARNESS_HOME_DIR}/.antigravity/skills`
	}
}

const isSafeSkillRelativePath = (relativePath: string): boolean => {
	if (relativePath === "" || relativePath.startsWith("/") || relativePath.includes("\0")) {
		return false
	}
	return !relativePath
		.split("/")
		.some((segment) => segment === "" || segment === "." || segment === "..")
}

/**
 * Plans real-file skill materialization into the harness's user-level skills directory outside
 * `/workspace`. Rejects unsafe skill names or traversal paths.
 */
export const planG2SkillFiles = (
	harness: G2NativeHarness,
	skills: ReadonlyArray<G2SkillSource>,
): ReadonlyArray<G2PlannedSkillFile> => {
	const root = g2SkillDirectory(harness)
	const planned: Array<G2PlannedSkillFile> = []
	const seenNames = new Set<string>()
	for (const skill of skills) {
		if (!SKILL_NAME_PATTERN.test(skill.name)) {
			throw new RangeError(`Invalid G2 skill name: ${skill.name}`)
		}
		if (seenNames.has(skill.name)) {
			continue
		}
		seenNames.add(skill.name)
		const skillDir = `${root}/${skill.name}`
		planned.push({ path: `${skillDir}/SKILL.md`, content: skill.content })
		for (const extra of skill.files ?? []) {
			if (!isSafeSkillRelativePath(extra.relativePath)) {
				throw new RangeError(
					`Invalid relative file path '${extra.relativePath}' in G2 skill '${skill.name}'.`,
				)
			}
			planned.push({
				path: `${skillDir}/${extra.relativePath}`,
				content: extra.content,
			})
		}
	}
	return planned
}

/**
 * Materializes skills as real files (never symlinks) outside `/workspace` owned by `harness:harness`.
 */
export const materializeG2Skills = (
	sandbox: Sandbox,
	harness: G2NativeHarness,
	skills: ReadonlyArray<G2SkillSource>,
): Effect.Effect<string, SandboxError> =>
	Effect.gen(function* () {
		const root = g2SkillDirectory(harness)
		const files = planG2SkillFiles(harness, skills)
		yield* sandbox.exec(["rm", "-rf", "--", root])
		yield* sandbox.exec(["mkdir", "-p", "--", root])
		for (const file of files) {
			yield* sandbox.writeFile(file.path, file.content)
		}
		yield* sandbox.exec(["chown", "-R", `${HARNESS_UNIX_USER}:${HARNESS_UNIX_USER}`, "--", root])
		return root
	})

/**
 * Removes user-level native skill directories for stale or unmounted harnesses.
 */
export const cleanG2SkillDirectories = (
	sandbox: Sandbox,
	exclude?: G2NativeHarness,
): Effect.Effect<void, SandboxError> =>
	Effect.forEach(
		exclude === undefined
			? G2_NATIVE_HARNESSES
			: G2_NATIVE_HARNESSES.filter((harness) => harness !== exclude),
		(harness) => sandbox.exec(["rm", "-rf", "--", g2SkillDirectory(harness)]),
		{ discard: true },
	)

/**
 * Materializes native MCP proxy configuration files for Claude Code, Codex, and OpenCode
 * pointing strictly at the external Checkfu MCP proxy (zero raw OAuth or API credentials inside
 * the container).
 */
export const materializeNativeMcpConfig = (
	sandbox: Sandbox,
	servers: ReadonlyArray<NativeMcpProxyEndpoint>,
): Effect.Effect<ReturnType<typeof buildNativeMcpConfigs>, SandboxError> =>
	Effect.gen(function* () {
		const bundle = buildNativeMcpConfigs(servers)
		yield* sandbox.exec([
			"mkdir",
			"-p",
			"--",
			`${HARNESS_HOME_DIR}/.claude`,
			`${HARNESS_HOME_DIR}/.codex`,
			`${HARNESS_HOME_DIR}/.config/opencode`,
		])
		yield* sandbox.writeFile(`${HARNESS_HOME_DIR}/.claude/mcp.json`, bundle.claudeJson)
		yield* sandbox.writeFile(`${HARNESS_HOME_DIR}/.codex/mcp.toml`, bundle.codexToml)
		yield* sandbox.writeFile(`${HARNESS_HOME_DIR}/.config/opencode/mcp.json`, bundle.opencodeJson)
		yield* sandbox.exec([
			"chown",
			"-R",
			`${HARNESS_UNIX_USER}:${HARNESS_UNIX_USER}`,
			"--",
			`${HARNESS_HOME_DIR}/.claude`,
			`${HARNESS_HOME_DIR}/.codex`,
			`${HARNESS_HOME_DIR}/.config/opencode`,
		])
		return bundle
	})
