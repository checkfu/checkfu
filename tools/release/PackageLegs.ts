import { execFileSync } from "node:child_process"
import * as Schema from "effect/Schema"

export const packageLegs = [
	{ name: "api", args: "--filter=@checkfu/api -- --shard=1/2" },
	{ name: "api-2", args: "--filter=@checkfu/api -- --shard=2/2" },
	{ name: "release", args: "--filter=@checkfu/release" },
	{ name: "app", args: "--filter=@checkfu/app" },
	{
		name: "rest",
		args: "--concurrency=1 --filter=!@checkfu/api --filter=!@checkfu/app --filter=!@checkfu/release",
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
	return packageLegs.flatMap((leg) => {
		if (leg.name === "api-2" && !tasks.has("@checkfu/api#test")) {
			return []
		}
		if (leg.name === "app" && !tasks.has("@checkfu/app#test")) {
			return []
		}
		// On main the clients journey already runs Package.test.ts.
		const job = leg.name === "release" ? { ...leg, args: "test:package " + leg.args } : leg
		return [
			job.name === "rest"
				? { ...job, releaseIncludesDocs: tasks.has("@checkfu/release#test") }
				: job,
		]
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
