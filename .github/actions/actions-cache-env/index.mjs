import { appendFileSync } from "node:fs"

const names = [
	"ACTIONS_RUNTIME_TOKEN",
	"ACTIONS_RESULTS_URL",
	"ACTIONS_CACHE_URL",
	"ACTIONS_CACHE_SERVICE_V2",
]
const present = names.filter((name) => (process.env[name] ?? "") !== "")
if (present.includes("ACTIONS_RUNTIME_TOKEN")) {
	process.stdout.write(`::add-mask::${process.env.ACTIONS_RUNTIME_TOKEN}\n`)
}
appendFileSync(
	process.env.GITHUB_ENV,
	present.map((name) => `${name}<<CHECKFU_EOF\n${process.env[name]}\nCHECKFU_EOF\n`).join(""),
)
process.stdout.write(`Exposed ${present.join(", ")}\n`)
