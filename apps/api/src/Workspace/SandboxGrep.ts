import type { Workspace } from "@cloudflare/computer"
import type { createPiTools } from "@cloudflare/computer/tools/pi-ai"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { callSignal } from "./CallSignal.ts"
import { AGENT_UNIX_USER } from "../Sandbox/Sandboxes.ts"
import type { InSandbox } from "./SandboxMount.ts"

type PiFiles = Parameters<typeof createPiTools>[0]["workspace"]["fs"]
type GrepOptions = NonNullable<Parameters<Workspace["fs"]["grep"]>[2]>
type GrepMatch = Awaited<ReturnType<Workspace["fs"]["grep"]>>[number]

const COMPLETE = "END"

// The workspace's own grep, run in the machine over the paths that come in, in their order: the
// same matching, line numbers, offset, limit and context lines. It prints each match as a line of
// JSON, then COMPLETE; it exits with 3 when a file cannot be read, for the workspace's grep to
// answer as it would.
const GREP = `const fs = require("node:fs")
const [pattern, regex, ignoreCase, offsetArg, limitArg, contextArg] = process.argv.slice(1)
const source = regex === "1" ? pattern : pattern.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&")
const matcher = new RegExp(source, ignoreCase === "1" ? "i" : "")
const [offset, limit, context] = [Number(offsetArg), Number(limitArg), Number(contextArg)]
const paths = fs.readFileSync(0, "utf8").split("\\0").filter((path) => path !== "")
const block = Buffer.alloc(1 << 20)
const out = []
const state = { seen: 0, accepted: 0 }
function* lines(path) {
  const fd = fs.openSync(path, "r")
  try {
    const decoder = new TextDecoder("utf-8", { fatal: false })
    let tail = ""
    let line = 1
    for (;;) {
      const read = fs.readSync(fd, block, 0, block.length, null)
      if (read === 0) break
      tail += decoder.decode(block.subarray(0, read), { stream: true })
      let newline = tail.indexOf("\\n")
      while (newline !== -1) {
        yield { line, text: tail.slice(0, newline) }
        line += 1
        tail = tail.slice(newline + 1)
        newline = tail.indexOf("\\n")
      }
    }
    tail += decoder.decode()
    if (tail.length > 0) yield { line, text: tail }
  } finally {
    fs.closeSync(fd)
  }
}
const scan = (path) => {
  const before = []
  const pending = []
  for (const current of lines(path)) {
    const isMatch = matcher.test(current.text)
    const contextLine = { ...current, isMatch }
    for (const item of pending) {
      item.match.context.push({ ...contextLine })
      item.remaining -= 1
    }
    while (pending.length > 0 && pending[0].remaining === 0) out.push(pending.shift().match)
    if (state.accepted >= limit && pending.length === 0) return true
    if (isMatch) {
      const index = state.seen
      state.seen += 1
      if (index >= offset && state.accepted < limit) {
        const match = { path, line: current.line, text: current.text }
        if (context > 0) {
          match.context = [...before.map((line) => ({ ...line })), { ...contextLine }]
          pending.push({ match, remaining: context })
        } else out.push(match)
        state.accepted += 1
      }
    }
    before.push(contextLine)
    if (before.length > context) before.shift()
    if (state.accepted >= limit && pending.length === 0) return true
  }
  for (const item of pending) out.push(item.match)
  return state.accepted >= limit
}
for (const path of paths) {
  let done
  try {
    done = scan(path)
  } catch {
    process.exit(3)
  }
  if (done) break
}
process.stdout.write(out.map((match) => JSON.stringify(match) + "\\n").join("") + "${COMPLETE}\\n")
`

const GrepMatches = Schema.Array(
	Schema.fromJsonString(
		Schema.Struct({
			path: Schema.String,
			line: Schema.Int,
			text: Schema.String,
			context: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({ line: Schema.Int, text: Schema.String, isMatch: Schema.Boolean }),
				),
			),
		}),
	),
)
const decodeMatches = Schema.decodeUnknownOption(GrepMatches)

const within = (path: string, roots: ReadonlyArray<string>): boolean =>
	!path.split("/").some((part) => part === "." || part === "..") &&
	roots.some((root) => path === root || path.startsWith(`${root}/`))

const isValidPattern = (pattern: string, options: GrepOptions): boolean => {
	try {
		new RegExp(options.regex === true ? pattern : "", options.ignoreCase === true ? "i" : "")
		return true
	} catch {
		return false
	}
}

/**
 * `fs` with a grep that searches a directory in the machine in one command: the workspace's own grep
 * reads each file of a machine directory with a command of its own. The machine runs the same
 * search over the same files in the same order, so the answer is the one it gives.
 */
export const withMachineGrep = (
	fs: Workspace["fs"],
	roots: ReadonlyArray<string>,
	inSandbox: InSandbox,
): PiFiles => {
	const grep = async (
		pattern: string,
		path: string,
		options: GrepOptions = {},
	): Promise<Array<GrepMatch>> => {
		const ownGrep = () => fs.grep(pattern, path, options)
		const offset = options.offset ?? 0
		const limit = options.limit ?? Number.MAX_SAFE_INTEGER
		if (!within(path, roots) || limit === 0 || !isValidPattern(pattern, options)) {
			return ownGrep()
		}
		const stat = await fs.stat(path).catch(() => undefined)
		if (stat === undefined || !stat.isDirectory) {
			return ownGrep()
		}
		const files = (
			await fs.find(path, options.include, options.exclude ? { exclude: options.exclude } : {})
		).flatMap((entry) => (entry.type === "file" ? [entry.path] : []))
		const signal = callSignal()
		signal?.throwIfAborted()
		const ran = await inSandbox(
			(sandbox) =>
				sandbox.exec(
					[
						"node",
						"-e",
						GREP,
						"--",
						pattern,
						options.regex === true ? "1" : "0",
						options.ignoreCase === true ? "1" : "0",
						String(offset),
						String(limit),
						String(options.context ?? 0),
					],
					{
						user: AGENT_UNIX_USER,
						stdin: new TextEncoder().encode(files.map((file) => `${file}\0`).join("")),
					},
				),
			signal,
		)
		const lines = ran.stdout.split("\n")
		if (ran.exitCode !== 0 || lines.at(-1) !== "" || lines.at(-2) !== COMPLETE) {
			return ownGrep()
		}
		const matches = decodeMatches(lines.slice(0, -2))
		return Option.isSome(matches)
			? matches.value.map(({ context, ...match }) =>
					context === undefined
						? match
						: { ...match, context: context.map((line) => ({ ...line })) },
				)
			: ownGrep()
	}
	return {
		stat: fs.stat.bind(fs),
		readFile: fs.readFile.bind(fs),
		writeFile: fs.writeFile.bind(fs),
		mkdir: fs.mkdir.bind(fs),
		rm: fs.rm.bind(fs),
		find: fs.find.bind(fs),
		readdir: fs.readdir.bind(fs),
		grep,
	}
}
