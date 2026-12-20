import type { Workspace } from "@cloudflare/computer"
import type { createPiTools } from "@cloudflare/computer/tools/pi-ai"
import { callSignal } from "./CallSignal.ts"
import { AGENT_UNIX_USER } from "../Sandbox/Sandboxes.ts"
import type { InSandbox } from "./SandboxMount.ts"

type PiFiles = Parameters<typeof createPiTools>[0]["workspace"]["fs"]
type GrepOptions = NonNullable<Parameters<Workspace["fs"]["grep"]>[2]>
type GrepMatch = Awaited<ReturnType<Workspace["fs"]["grep"]>>[number]

const UNREADABLE = -1

// Counts each file's matching lines the way the workspace's grep matches them, in the order the
// paths come, until `needed` matches are counted. A file it cannot read is listed as unreadable,
// for the workspace's grep to answer as it would.
const COUNT_MATCHES = `const fs = require("node:fs")
const [pattern, regex, ignoreCase, needed] = process.argv.slice(1)
const source = regex === "1" ? pattern : pattern.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&")
const matcher = new RegExp(source, ignoreCase === "1" ? "i" : "")
const paths = fs.readFileSync(0, "utf8").split("\\0").filter((path) => path !== "")
const block = Buffer.alloc(1 << 20)
const count = (path) => {
  const fd = fs.openSync(path, "r")
  try {
    const decoder = new TextDecoder("utf-8", { fatal: false })
    let tail = ""
    let found = 0
    for (;;) {
      const read = fs.readSync(fd, block, 0, block.length, null)
      if (read === 0) break
      tail += decoder.decode(block.subarray(0, read), { stream: true })
      let newline = tail.indexOf("\\n")
      while (newline !== -1) {
        if (matcher.test(tail.slice(0, newline))) found += 1
        tail = tail.slice(newline + 1)
        newline = tail.indexOf("\\n")
      }
    }
    tail += decoder.decode()
    if (tail.length > 0 && matcher.test(tail)) found += 1
    return found
  } finally {
    fs.closeSync(fd)
  }
}
let total = 0
const out = []
for (const path of paths) {
  let found
  try {
    found = count(path)
  } catch {
    found = ${UNREADABLE}
  }
  if (found === 0) continue
  out.push(String(found), path)
  if (found > 0) total += found
  if (total >= Number(needed)) break
}
process.stdout.write(out.map((part) => part + "\\0").join(""))
`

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
 * reads each file of a machine directory with a command of its own. The machine counts each file's
 * matches, and the workspace's grep reads only the files with matches on the page asked for, so the
 * answer is the one it gives.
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
		const counted = await inSandbox(
			(sandbox) =>
				sandbox.exec(
					[
						"node",
						"-e",
						COUNT_MATCHES,
						"--",
						pattern,
						options.regex === true ? "1" : "0",
						options.ignoreCase === true ? "1" : "0",
						String(Math.min(offset + limit, Number.MAX_SAFE_INTEGER)),
					],
					{
						user: AGENT_UNIX_USER,
						stdin: new TextEncoder().encode(files.map((file) => `${file}\0`).join("")),
					},
				),
			signal,
		)
		if (counted.exitCode !== 0) {
			return ownGrep()
		}
		const parts = counted.stdout.split("\0")
		const matches: Array<GrepMatch> = []
		let seen = 0
		for (let at = 0; at + 1 < parts.length && matches.length < limit; at += 2) {
			const found = Number(parts[at])
			const file = parts[at + 1] ?? ""
			if (found !== UNREADABLE && seen + found <= offset) {
				seen += found
				continue
			}
			const skip = Math.max(0, offset - seen)
			const page = await fs.grep(pattern, file, {
				...(options.regex === undefined ? {} : { regex: options.regex }),
				...(options.ignoreCase === undefined ? {} : { ignoreCase: options.ignoreCase }),
				...(options.context === undefined ? {} : { context: options.context }),
				limit: Math.min(skip + limit - matches.length, Number.MAX_SAFE_INTEGER),
			})
			seen += page.length
			matches.push(...page.slice(skip))
		}
		return matches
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
