import { execFileSync } from "node:child_process"
import * as Schema from "effect/Schema"

export const packageLegs = [
	{ name: "api", filter: "--filter=@checkfu/api -- --shard=1/2" },
	{ name: "api-2", filter: "--filter=@checkfu/api -- --shard=2/2" },
	{ name: "release", filter: "--filter=@checkfu/release" },
	{ name: "app", filter: "--filter=@checkfu/app" },
	{
		name: "rest",
		filter:
			"--concurrency=1 --filter=!@checkfu/api --filter=!@checkfu/app --filter=!@checkfu/release",
	},
] as const

const plan = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			tasks: Schema.Array(Schema.Struct({ taskId: Schema.String })),
		}),
	),
)

export const affectedPackageLegs = (json: string) => {
	const tasks = new Set(plan(json).tasks.map(({ taskId }) => taskId))
	// The first API job also runs Bun. Release and rest run Python and executable docs.
	return packageLegs.filter(({ name }) => {
		if (name === "api-2") {
			return tasks.has("@checkfu/api#test")
		}
		if (name === "app") {
			return tasks.has("@checkfu/app#test")
		}
		return true
	})
}

if (import.meta.main) {
	const selected =
		process.env["TURBO_AFFECTED"] !== "--affected"
			? packageLegs
			: affectedPackageLegs(
					execFileSync("bun", ["x", "turbo", "run", "test", "--affected", "--dry=json"], {
						encoding: "utf8",
						maxBuffer: 64 * 1024 * 1024,
					}),
				)
	process.stdout.write("packages=" + JSON.stringify(selected.map((leg) => ({ leg }))) + "\n")
}
