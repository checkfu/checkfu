import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { expect, it } from "vitest"
import * as Schema from "effect/Schema"
import {
	Evidence,
	browserBuildCommand,
	groups,
	journeys,
	matrix,
	surfaces,
} from "./Verification.ts"
import type { Group, Source } from "./Verification.ts"

const source: Source = { commit: "candidate", fingerprint: "all-source-bytes", dirty: false }
const command = (group: Group) => {
	const { cwd, script } = groups(group)
	return ["bun", "run", "--cwd", `/checkout/${cwd}`, script]
}

const execution = (
	options: {
		file?: string
		status?: string
		success?: boolean
		duplicate?: boolean
		apiReplyRecovery?: boolean
	} = {},
): Evidence => ({
	group: "mcp",
	source,
	finishedSource: source,
	startedAt: "2026-11-27T00:00:00Z",
	finishedAt: "2026-11-27T00:00:01Z",
	node: "v24",
	platform: "linux/x64",
	command: command("mcp"),
	exitCode: 0,
	runner: {
		success: options.success ?? true,
		testResults: [
			{
				name: options.file ?? "/checkout/apps/mcp/test/Mcp.interoperability.test.ts",
				assertionResults: [
					"mcp-uncertain-create",
					...(options.apiReplyRecovery === true ? ["mcp-agent-create-api-reply"] : []),
				].map((id) => ({
					title: "retry",
					fullName: `independent retry ${id}`,
					status: options.status ?? "passed",
					tags: ["acceptance", id],
					failureMessages: [],
					meta: {},
				})),
			},
		].flatMap((file) => (options.duplicate === true ? [file, file] : [file])),
	},
})
const retry = (runs: ReadonlyArray<Evidence>) =>
	matrix(source, runs).cases.find((row) => row.id === "mcp-uncertain-create")

it.each([
	{ id: "model-usage-provider-retries", cases: ["none", "admission", "settlement"] },
	{ id: "harness-automation-handoff", cases: AGENT_HARNESSES },
])("requires genuine case identities from the owning file for $id", ({ id, cases }) => {
	const journey = journeys.find((entry) => entry.id === id)!
	const template = execution()
	const assertion = template.runner!.testResults[0]!.assertionResults[0]!
	const filePath = `/checkout/${journey.file}`
	const run = (
		clauses: ReadonlyArray<string | undefined>,
		statuses = clauses.map(() => "passed"),
		file = filePath,
	) => {
		const evidence: Evidence = {
			...template,
			group: journey.group,
			command: command(journey.group),
			runner: {
				success: true,
				testResults: [
					{
						name: file,
						assertionResults: clauses.map((clause, index) => ({
							...assertion,
							title: `renamed case ${index}`,
							fullName: `distinct renamed case ${index}`,
							status: statuses[index]!,
							tags: ["acceptance", id],
							meta: clause === undefined ? {} : { contractClause: clause },
						})),
					},
				],
			},
		}
		return matrix(source, [evidence]).cases.find((entry) => entry.id === id)
	}
	const rest = cases.slice(1)
	expect(run([...cases].reverse())?.status).toBe("passed")
	expect(run(rest)?.status).toBe("unverified")
	expect(run([...rest, rest[0]])?.status).toBe("unverified")
	expect(run([...rest, "unknown"])?.status).toBe("unverified")
	expect(run([...rest, undefined])?.status).toBe("unverified")
	expect(run([...cases, "unexpected extra case"])?.status).toBe("unverified")
	expect(run(cases, ["skipped", ...rest.map(() => "passed")])?.status).toBe("unverified")
	expect(run(cases, ["failed", ...rest.map(() => "passed")])?.status).toBe("failed")
	expect(run(cases, undefined, "/checkout/unrelated.test.ts")?.status).toBe("unverified")
})

it("requires settled unpriced recovery evidence alongside the known-cost harness cases", () => {
	const id = "session-spend-limit-unpriced"
	const knownId = "harness-session-spend-limit"
	const assertion = (tag: string, clause: string) => ({
		title: clause,
		fullName: `${tag} ${clause}`,
		status: "passed",
		tags: ["acceptance", tag],
		failureMessages: [],
		meta: { contractClause: clause },
	})
	const knownCases = AGENT_HARNESSES.map((harness) => assertion(knownId, harness))
	const report = (clause?: string) =>
		matrix(source, [
			{
				...execution(),
				group: "provider-turns",
				command: command("provider-turns"),
				runner: {
					success: true,
					testResults: [
						{
							name: "/checkout/apps/api/test/workerd/ProviderCredentials.workerd.ts",
							assertionResults: [
								...knownCases,
								...(clause === undefined ? [] : [assertion(id, clause)]),
							],
						},
					],
				},
			},
		])
	const knownOnly = report()
	expect(knownOnly.cases.find((row) => row.id === knownId)?.status).toBe("passed")
	expect(knownOnly.blockers).toContainEqual({
		id,
		reason: "Required case missing, duplicated or in the wrong file",
	})
	expect(report("budget-reached").cases.find((row) => row.id === id)?.status).toBe("unverified")
	expect(report("settled-unpriced-recovery").cases.find((row) => row.id === id)?.status).toBe(
		"passed",
	)
})

it("assigns every applicable surface a registered journey before running the release gate", () => {
	const unassigned = matrix(source, []).cells.flatMap(({ id, surfaces }) =>
		Object.entries(surfaces)
			.filter(([, cell]) => cell.status === "unverified" && cell.cases === undefined)
			.map(([surface]) => ({ id, surface })),
	)
	expect(unassigned).toEqual([])
})

it("requires installed-client journeys to use the exact qualified package record", () => {
	const installedGroups = [
		"clients",
		"coding-sdk-mcp",
		"coding-cli-yaml",
		"workflow-workerd",
		"project",
		"browser",
	] as const
	const integrity = "sha512-qualified"
	const release = {
		integrity,
		contract: { baselineDigest: "same", candidateDigest: "same", differences: [] },
	}
	for (const group of installedGroups) {
		const journey = journeys.find((entry) => entry.group === group && entry.usesPackageCandidates)!
		const run = (observedIntegrity?: string): Evidence => ({
			...execution(),
			group,
			command: command(group),
			...(group === "browser"
				? { preparation: { command: browserBuildCommand, exitCode: 0 } }
				: {}),
			runner: {
				success: true,
				testResults: [
					{
						name: `/checkout/${journey.file}`,
						assertionResults: [
							{
								title: journey.id,
								fullName: journey.id,
								status: "passed",
								tags: ["acceptance", journey.id],
								failureMessages: [],
								meta: { candidateIntegrity: observedIntegrity },
							},
						],
					},
				],
			},
		})
		const result = (report: ReturnType<typeof matrix>) =>
			report.cases.find(({ id }) => id === journey.id)
		const diagnostic = matrix(source, [run()])
		expect(result(diagnostic)?.status).toBe("passed")
		expect(diagnostic.blockers).toContainEqual(
			expect.objectContaining({ id: "release-package-record" }),
		)
		expect(result(matrix(source, [run(integrity)], release))?.status).toBe("passed")
		const candidate = matrix(source, [run(integrity)], { integrity })
		expect(result(candidate)?.status).toBe("passed")
		expect(candidate.releaseQualified).toBe(false)
		expect(candidate.contract).toBeUndefined()
		for (const report of [run(), run("sha512-rebuilt-from-the-same-commit")]) {
			expect(result(matrix(source, [report], release))).toMatchObject({
				status: "unverified",
				reason: "Installed package evidence does not match the qualified release record",
			})
			expect(result(matrix(source, [report], { integrity }))?.status).toBe("unverified")
		}
	}
})

it("reports public contract drift as a release blocker with passing journey evidence", () => {
	const run = execution()
	const contract = {
		baselineDigest: "before",
		candidateDigest: "after",
		differences: ["~ HTTP openapi"],
	}
	const report = matrix(source, [run], { integrity: "sha512-qualified", contract })
	expect(report.cases.find(({ id }) => id === "mcp-uncertain-create")?.status).toBe("passed")
	expect(report.contract).toEqual(contract)
	expect(report.blockers.map(({ id }) => id)).toContain("release-public-contract")
	expect(report.releaseQualified).toBe(false)
})

it("binds the installed-client case without requiring packages for a server-only case in the same group", () => {
	const ids = ["model-request-accounting", "model-usage-clients", "pi-replies-only-restart"]
	const run: Evidence = {
		...execution(),
		group: "project",
		command: command("project"),
		runner: {
			success: true,
			testResults: [
				{
					name: "/checkout/apps/api/test/workerd/PiSession.workerd.ts",
					assertionResults: ids.map((id) => ({
						title: id,
						fullName: id,
						status: "passed",
						tags: ["acceptance", id],
						failureMessages: [],
						meta: {},
					})),
				},
			],
		},
	}
	const report = matrix(source, [run], {
		integrity: "sha512-qualified",
		contract: { baselineDigest: "same", candidateDigest: "same", differences: [] },
	})
	expect(report.cases.find(({ id }) => id === ids[0])?.status).toBe("passed")
	expect(report.cases.find(({ id }) => id === ids[2])?.status).toBe("passed")
	expect(report.cases.find(({ id }) => id === ids[1])).toMatchObject({
		status: "unverified",
		reason: "Installed package evidence does not match the qualified release record",
	})
})

it("requires every distinct case of a registered journey to pass", () => {
	const journey = journeys.find((row) => (row.expectedCases ?? 1) > 1)!
	const count = journey.expectedCases!
	const run = (lastStatus: string, omit = false): Evidence => ({
		...execution(),
		group: journey.group,
		command: command(journey.group),
		runner: {
			success: true,
			testResults: [
				{
					name: `/checkout/${journey.file}`,
					assertionResults: Array.from({ length: count - (omit ? 1 : 0) }, (_, index) => ({
						title: `case ${index}`,
						fullName: `distinct case ${index}`,
						status: index === count - 1 ? lastStatus : "passed",
						tags: ["acceptance", journey.id],
						failureMessages: [],
						meta: {},
					})),
				},
			],
		},
	})
	const status = (evidence: Evidence) =>
		matrix(source, [evidence]).cases.find((row) => row.id === journey.id)?.status
	expect(status(run("passed"))).toBe("passed")
	expect(status(run("failed"))).toBe("failed")
	expect(status(run("skipped"))).toBe("unverified")
	expect(status(run("passed", true))).toBe("unverified")
})

it("accepts a registered journey that reports more cases than its minimum", () => {
	const journey = journeys.find(
		(row) => (row.expectedCases ?? 1) > 1 && row.requiredClauses === undefined,
	)!
	const evidence: Evidence = {
		...execution(),
		group: journey.group,
		command: command(journey.group),
		runner: {
			success: true,
			testResults: [
				{
					name: `/checkout/${journey.file}`,
					assertionResults: Array.from({ length: journey.expectedCases! + 1 }, (_, index) => ({
						title: `case ${index}`,
						fullName: `distinct case ${index}`,
						status: "passed",
						tags: ["acceptance", journey.id],
						failureMessages: [],
						meta: {},
					})),
				},
			],
		},
	}
	expect(matrix(source, [evidence]).cases.find((row) => row.id === journey.id)?.status).toBe(
		"passed",
	)
})

it.each(["deepseek", "opencode", "codex", "claude-code", "antigravity", "grok-build", "custom"])(
	"requires the %s executor contract as a runtime guarantee",
	(harness) => {
		const id = `${harness}-turn-executor`
		const journey = journeys.find((row) => row.id === id)!
		const clauses = journey.requiredClauses!
		const report = (reported: ReadonlyArray<string | undefined>) => {
			const run: Evidence = {
				...execution(),
				group: journey.group,
				command: command(journey.group),
				runner: {
					success: true,
					testResults: [
						{
							name: `/checkout/${journey.file}`,
							assertionResults: reported.map((clause, index) => ({
								title: `renamed case ${index}`,
								fullName: `distinct renamed case ${index}`,
								status: "passed",
								tags: ["acceptance", journey.id],
								failureMessages: [],
								meta: clause === undefined ? {} : { contractClause: clause },
							})),
						},
					],
				},
			}
			return matrix(source, [run])
		}
		const complete = report([...clauses].reverse())
		expect(complete.cases.find((row) => row.id === id)?.status).toBe("passed")
		expect(complete.cells.find((row) => row.id === id)).toBeUndefined()
		expect(complete.blockers.some((row) => row.id === id)).toBe(false)
		for (const invalid of [clauses[1], "unexpected", undefined]) {
			const incomplete = report([...clauses.slice(1), invalid])
			expect(incomplete.cases.find((row) => row.id === id)?.status).toBe("unverified")
			expect(incomplete.blockers.some((row) => row.id === id)).toBe(true)
		}
	},
)

it("requires the turn executor pin outage case without client surface cells", () => {
	const id = "turn-executor-pin-outage"
	const report = matrix(source, [])
	expect(report.cells.find((row) => row.id === id)).toBeUndefined()
	expect(report.blockers.some((row) => row.id === id)).toBe(true)
})

it.each([
	"deepseek-redirect",
	"deepseek-receipt-recovery",
	"messages-harness-request-accounting",
	"native-harness-interrupt-history",
	"opencode-catalog",
	"opencode-history",
	"deepseek-history",
	"managed-harness-tools",
	"alternate-approved-after-restart",
	"mounted-admission-races",
	"mixed-mount-capacity",
])("requires server-side runtime evidence for %s", (id) => {
	const report = matrix(source, [])
	const cell = report.cells.find((row) => row.id === id)
	for (const surface of surfaces) {
		expect(cell?.surfaces[surface]?.status).toBe(
			surface === "api" ? "unverified" : "not applicable",
		)
	}
	expect(report.blockers.some((row) => row.id === id)).toBe(true)
})

it("selects the versioned mount cases in the default coding runs", () => {
	const installed = groups("coding-sdk-mcp").tagsFilter.split(" || ")
	const commands = groups("coding-cli-yaml").tagsFilter.split(" || ")
	for (const feature of ["artifact-mount", "skill-mount"]) {
		for (const surface of ["api", "sdk", "mcp"]) {
			expect(installed).toContain(`${feature}-${surface}`)
			expect(commands).not.toContain(`${feature}-${surface}`)
		}
		for (const surface of ["cli", "yaml"]) {
			expect(commands).toContain(`${feature}-${surface}`)
			expect(installed).not.toContain(`${feature}-${surface}`)
		}
	}
	expect(installed).toContain("automation-schedule-sdk")
	expect(commands).toContain("automation-schedule-cli-yaml")
})

it("registers both scheduler fault cases alongside the harness Automation journeys", () => {
	const file = "test/workerd/ScheduleArming.workerd.ts"
	const group = groups("harness-automations")
	expect(group.files).toEqual(["test/workerd/HarnessAutomations.workerd.ts", file])
	expect(
		journeys
			.filter(
				(journey) =>
					journey.group === "harness-automations" && journey.file === `${group.cwd}/${file}`,
			)
			.map((journey) => journey.id),
	).toEqual(["automation-schedule-failed-arming", "automation-schedule-failed-replacement"])
	expect(groups("harnesses").files).toEqual(["test/workerd/Harnesses.workerd.ts"])
})

it("combines only the independently executed coding drivers into their feature's surface cells", () => {
	const coding = journeys.filter(({ feature }) => feature === "coding-task")
	const runs = (
		options: {
			omit?: string
			wrongFile?: string
			failed?: string
			duplicate?: string
			build?: "missing" | "failed" | "other"
		} = {},
	) => {
		const evidence: Array<Evidence> = []
		for (const group of ["machines", "coding-sdk-mcp", "coding-cli-yaml", "browser"] as const) {
			const results: Array<NonNullable<Evidence["runner"]>["testResults"][number]> = []
			const run: Evidence = {
				...execution(),
				group,
				command: command(group),
				...(group !== "browser" || options.build === "missing"
					? {}
					: {
							preparation: {
								command:
									options.build === "other" ? ["bun", "build", "elsewhere"] : browserBuildCommand,
								exitCode: options.build === "failed" ? 1 : 0,
							},
						}),
				runner: { success: true, testResults: results },
			}
			for (const journey of coding.filter(
				(row) => row.group === group && row.id !== options.omit,
			)) {
				const result = {
					name:
						options.wrongFile === journey.id
							? "/checkout/apps/app/test/browser-agent-journey.test.ts"
							: `/checkout/${journey.file}`,
					assertionResults: [
						{
							title: journey.id,
							fullName: journey.id,
							status: options.failed === journey.id ? "failed" : "passed",
							tags: ["acceptance", journey.id],
							failureMessages: [],
							meta: {},
						},
					],
				}
				results.push(result)
				if (options.duplicate === journey.id) {
					results.push(result)
				}
			}
			evidence.push(run)
		}
		return matrix(source, evidence)
	}
	const feature = (result: ReturnType<typeof matrix>) =>
		result.cells.find(({ id }) => id === "coding-task")
	const complete = runs()
	expect(feature(complete)?.surfaces).toEqual(
		Object.fromEntries(
			surfaces.map((surface) => [
				surface,
				{
					status: "passed",
					cases: [surface === "api" ? "coding-task-worker" : `coding-task-${surface}`],
				},
			]),
		),
	)
	expect(complete.blockers.some(({ id }) => id === "coding-task")).toBe(false)
	for (const broken of [{ omit: "coding-task-ui" }, { wrongFile: "coding-task-ui" }]) {
		const result = runs(broken)
		expect(feature(result)?.surfaces["api"]?.status).toBe("passed")
		expect(feature(result)?.surfaces["ui"]?.status).toBe("unverified")
		expect(result.blockers.some(({ id }) => id === "coding-task")).toBe(true)
	}
	for (const build of ["missing", "failed", "other"] as const) {
		const result = runs({ build })
		expect(feature(result)?.surfaces["api"]?.status).toBe("passed")
		expect(feature(result)?.surfaces["ui"]?.status).toBe("unverified")
		expect(result.blockers.some(({ id }) => id === "coding-task")).toBe(true)
	}
	expect(feature(runs({ failed: "coding-task-mcp" }))?.surfaces["mcp"]?.status).toBe("failed")
	expect(feature(runs({ duplicate: "coding-task-sdk" }))?.surfaces["sdk"]?.status).toBe(
		"unverified",
	)
})

it("requires OAuth evidence on the surfaces each journey exercises", () => {
	const report = matrix(source, [])
	const owned = [
		["browser-mcp-oauth", ["ui", "api"]],
		["oauth-client-bindings", ["sdk", "cli", "yaml", "mcp"]],
		["oauth-authored-automation", ["yaml", "cli"]],
		["oauth-reservation-visibility", ["ui"]],
		["oauth-dashboard-form", ["ui"]],
	] as const
	for (const [id, interfaces] of owned) {
		const cell = report.cells.find((row) => row.id === id)
		for (const surface of surfaces) {
			expect(cell?.surfaces[surface]?.status).toBe(
				interfaces.some((owner) => owner === surface) ? "unverified" : "not applicable",
			)
		}
		expect(report.blockers.some((blocker) => blocker.id === id)).toBe(true)
	}
})

it("requires the named OAuth dispatch guarantees alongside the case count", () => {
	const template = execution()
	const assertion = template.runner!.testResults[0]!.assertionResults[0]!
	const run = (
		clauses: ReadonlyArray<string | undefined>,
		options: {
			readonly firstStatus?: string
			readonly file?: string
			readonly duplicateName?: boolean
		} = {},
	) => {
		const input: Evidence = {
			...template,
			group: "api",
			command: command("api"),
			runner: {
				success: true,
				testResults: [
					{
						name: options.file ?? "/checkout/apps/api/test/OAuthCredentials.test.ts",
						assertionResults: clauses.map((clause, index) => ({
							...assertion,
							fullName: options.duplicateName === true ? "duplicate" : `renamed case ${index}`,
							status: index === 0 ? (options.firstStatus ?? "passed") : "passed",
							tags: ["acceptance", "oauth-request-dispatch"],
							meta: clause === undefined ? {} : { contractClause: clause },
						})),
					},
				],
			},
		}
		return matrix(source, [input]).cases.find(({ id }) => id === "oauth-request-dispatch")?.status
	}
	const expected = journeys.find(({ id }) => id === "oauth-request-dispatch")?.expectedCases ?? 0
	const required = [
		"shared-refresh",
		"concurrent-tool-refresh",
		"late-revocation",
		"tool-call-no-replay",
	]
	const cases = Array.from({ length: expected }, (_, index) => required[index])
	expect(run(cases.toReversed())).toBe("passed")
	expect(run(cases.slice(0, -1))).toBe("unverified")
	expect(run([...cases, undefined])).toBe("passed")
	for (const missing of required) {
		expect(run(cases.map((clause) => (clause === missing ? undefined : clause)))).toBe("unverified")
	}
	expect(run([...cases, required[0]])).toBe("unverified")
	expect(run(cases, { duplicateName: true })).toBe("unverified")
	expect(run(cases, { firstStatus: "failed" })).toBe("failed")
	expect(run(cases, { firstStatus: "skipped" })).toBe("unverified")
	expect(run(cases, { file: "/checkout/other.test.ts" })).toBe("unverified")
})

it("blocks release when OAuth form evidence omits resource-scoped settings", () => {
	const id = "oauth-dashboard-form"
	const report = (hasResourceSettings: boolean) =>
		matrix(source, [
			{
				...execution(),
				group: "ui",
				command: command("ui"),
				runner: {
					success: true,
					testResults: [
						{
							name: "/checkout/apps/app/test/mcp-connection.test.ts",
							assertionResults: Array.from({ length: 5 }, (_, index) => ({
								title: `case ${index}`,
								fullName: `OAuth form case ${index}`,
								status: "passed",
								tags: ["acceptance", id],
								failureMessages: [],
								meta:
									hasResourceSettings && index === 4
										? { contractClause: "scope-settings-to-resource" }
										: {},
							})),
						},
					],
				},
			},
		])
	expect(report(true).blockers.some((blocker) => blocker.id === id)).toBe(false)
	expect(report(false).blockers).toContainEqual({
		id,
		reason: "Required case missing, duplicated or in the wrong file",
	})
})

it("requires each admission guard independently and preserves its proof scope", () => {
	const template = execution().runner?.testResults[0]?.assertionResults[0]
	expect(template).toBeDefined()
	const evidence: Evidence = {
		...execution(),
		group: "domain",
		command: command("domain"),
		runner: {
			success: true,
			testResults: [
				{
					name: "/checkout/packages/domain/test/MountedSession.verify.test.ts",
					assertionResults: ["file-admission-guard", "artifact-admission-guard"].map((id) => ({
						...template!,
						tags: ["acceptance", id],
					})),
				},
			],
		},
	}
	const report = matrix(source, [evidence])
	expect(report.cases.find(({ id }) => id === "file-admission-guard")).toMatchObject({
		status: "passed",
		surfaces: [],
		boundary: expect.stringContaining("bounded to two items"),
	})
	expect(report.cases.find(({ id }) => id === "artifact-admission-guard")).toMatchObject({
		status: "passed",
		surfaces: [],
	})
	expect(report.cases.find(({ id }) => id === "memory-admission-guard")?.status).toBe("unverified")
	expect(report.blockers.map(({ id }) => id)).toContain("memory-admission-guard")
	expect(report.cases.find(({ id }) => id === "mounted-admission-races")?.status).toBe("unverified")
})

it("requires the mixed mount proof and the full-capacity Worker case independently", () => {
	const proof = "mixed-mount-admission-guard"
	const capacity = "mixed-mount-capacity"
	const results = execution().runner!.testResults[0]!.assertionResults[0]!
	const run = (id: string, group: Group, file: string, status = "passed"): Evidence => ({
		...execution(),
		group,
		command: command(group),
		runner: {
			success: status === "passed",
			testResults: [
				{
					name: `/checkout/${file}`,
					assertionResults: [{ ...results, status, tags: ["acceptance", id] }],
				},
			],
		},
	})
	const proofFile = "packages/domain/test/MountedSession.verify.test.ts"
	const capacityFile = "apps/api/test/workerd/SessionAdmission.workerd.ts"
	const proofRun = run(proof, "domain", proofFile)
	const capacityRun = run(capacity, "provider-turns", capacityFile)
	const blockersFor = (runs: ReadonlyArray<Evidence>) =>
		new Set(
			matrix(source, runs)
				.blockers.map(({ id }) => id)
				.filter((id) => id === proof || id === capacity),
		)
	expect(blockersFor([proofRun])).toEqual(new Set([capacity]))
	expect(blockersFor([capacityRun])).toEqual(new Set([proof]))
	expect(blockersFor([proofRun, run(capacity, "provider-turns", capacityFile, "failed")])).toEqual(
		new Set([capacity]),
	)
	expect(blockersFor([run(proof, "domain", proofFile, "failed"), capacityRun])).toEqual(
		new Set([proof]),
	)
	const passing = matrix(source, [proofRun, capacityRun])
	expect(blockersFor([proofRun, capacityRun]).size).toBe(0)
	expect(passing.cases.find(({ id }) => id === proof)?.boundary).toContain("solver's path limit")
})

it("credits only the API evidence that exercises inputs on actual Automation runs", () => {
	const id = "automation-session-inputs"
	const sourceFile = "test/Api.automations.test.ts"
	expect(groups("api").files).toContain(sourceFile)
	const fixture = execution()
	const assertion = fixture.runner!.testResults[0]!.assertionResults[0]!
	const evidence = (group: Group, file: string, tags: Array<string>): Evidence => ({
		...fixture,
		group,
		command: command(group),
		runner: {
			success: true,
			testResults: [{ name: file, assertionResults: [{ ...assertion, tags }] }],
		},
	})
	const path = `/checkout/apps/api/${sourceFile}`
	const row = (input: Evidence) => matrix(source, [input]).cases.find((item) => item.id === id)
	const tags = ["acceptance", id]
	const direct = evidence("api", path, tags)
	expect(row(direct)).toMatchObject({ status: "passed", surfaces: ["api"] })
	expect(
		row(evidence("api", "/checkout/apps/api/test/Api.mounted-admission.test.ts", tags))?.status,
	).toBe("unverified")
	expect(row(evidence("api", path, ["acceptance"]))?.status).toBe("unverified")
	expect(row(evidence("mcp", path, tags))?.status).toBe("unverified")
	expect(matrix(source, [direct]).blockers.map((item) => item.id)).toContain(
		"automation-context-reuse",
	)
})

it("only credits a domain claim when its tag is in its registered file", () => {
	const fileProof = "test/Files.verify.test.ts"
	const mountProof = "test/MountedSession.verify.test.ts"
	const mountDecision = "test/MountedSession.test.ts"
	const usageProof = "test/ModelUsage.verify.test.ts"
	const oauthProof = "test/OAuthGrant.verify.test.ts"
	expect(groups("domain").files.toSorted()).toEqual(
		[usageProof, oauthProof, fileProof, mountProof, mountDecision].toSorted(),
	)
	for (const [id, expected, wrong] of [
		["model-usage-admission-proof", usageProof, fileProof],
		["model-usage-settlement-proof", usageProof, fileProof],
		["oauth-lifecycle-proof", oauthProof, fileProof],
		["file-domain-proof", fileProof, mountProof],
		["file-admission-guard", mountProof, fileProof],
		["artifact-admission-guard", mountProof, fileProof],
		["memory-admission-guard", mountProof, fileProof],
		["mixed-mount-owner-check", mountDecision, mountProof],
	] as const) {
		const run = (file: string) => {
			const template = execution()
			const assertion = template.runner!.testResults[0]!.assertionResults[0]!
			const input: Evidence = {
				...template,
				group: "domain",
				command: command("domain"),
				runner: {
					success: true,
					testResults: [
						{
							name: ["", "checkout", "packages/domain", file].join("/").replaceAll("/", "\\"),
							assertionResults: [{ ...assertion, tags: ["acceptance", id] }],
						},
					],
				},
			}
			return matrix(source, [input]).cases.find((row) => row.id === id)?.status
		}
		expect(run(expected), id).toBe("passed")
		expect(run(wrong), id).toBe("unverified")
		expect(run(`test/duplicates/packages/domain/${expected}`), id).toBe("unverified")
	}
})

it("requires one actual passing case from the registered file and the exact tested source", () => {
	expect(retry([execution()])?.status).toBe("passed")
	expect(retry([])?.status).toBe("unverified")
	expect(retry([execution(), execution()])?.status).toBe("unverified")
	for (const change of [{ commit: "older" }, { fingerprint: "different bytes" }, { dirty: true }]) {
		expect(retry([{ ...execution(), source: { ...source, ...change } }])?.status).toBe("unverified")
		expect(retry([{ ...execution(), finishedSource: { ...source, ...change } }])?.status).toBe(
			"unverified",
		)
	}
	expect(retry([execution({ file: "/checkout/unrelated.test.ts" })])?.status).toBe("unverified")
})

it("never promotes skipped, absent, duplicated or interrupted runner results to a pass", () => {
	for (const status of ["skipped", "pending", "todo", "disabled"]) {
		expect(retry([execution({ status })])?.status).toBe("unverified")
	}
	expect(retry([{ ...execution(), runner: null }])?.status).toBe("unverified")
	expect(retry([{ ...execution(), exitCode: 1 }])?.status).toBe("unverified")
	expect(retry([execution({ status: "failed", success: false })])?.status).toBe("failed")
	expect(retry([execution({ duplicate: true })])?.status).toBe("unverified")
})

it("keeps untouched surfaces, actual browser behavior and unsupported promises outside passing evidence", () => {
	const partial = matrix(source, [execution()])
	const incomplete = partial.cells.find((row) => row.id === "agent-create-recovery")
	expect(incomplete?.surfaces["mcp"]).toMatchObject({ status: "unverified" })
	const report = matrix(source, [execution({ apiReplyRecovery: true })])
	const cell = report.cells.find((row) => row.id === "agent-create-recovery")
	expect(cell?.surfaces["mcp"]).toMatchObject({ status: "passed" })
	for (const surface of ["api", "cli", "sdk", "ui", "yaml"]) {
		expect(cell?.surfaces[surface]).toMatchObject({ status: "unverified" })
	}
	expect(report.cases.find((row) => row.id === "oauth-authored-automation")?.status).toBe(
		"unverified",
	)
	expect(report.cases.find((row) => row.id === "deployment-source")?.status).toBe("unverified")
	expect(report.blockers.map((blocker) => blocker.id)).toContain("deployment-source")
	expect(report.releaseQualified).toBe(false)
})

it("decodes a hosted browser report and credits only the passing case in its owning file", () => {
	const template = execution().runner!.testResults[0]!.assertionResults[0]!
	const report = (file: string, status: string): Evidence => ({
		...execution(),
		group: "browser",
		command: command("browser"),
		preparation: { command: browserBuildCommand, exitCode: 0 },
		runner: {
			success: true,
			testResults: [
				{
					name: file,
					assertionResults: [
						{ ...template, status, tags: ["acceptance", "browser-agent-conflict"] },
					],
				},
			],
		},
	})
	const file = "/checkout/apps/app/test/browser-agent-journey.test.ts"
	const decode = Schema.decodeSync(Schema.fromJsonString(Evidence))
	for (const [sourceFile, status, expected] of [
		[file, "passed", "passed"],
		[file, "skipped", "unverified"],
		["/checkout/apps/app/test/user-journey.test.ts", "passed", "unverified"],
	]) {
		const evidence = decode(JSON.stringify(report(sourceFile!, status!)))
		const result = matrix(source, [evidence])
		expect(result.cases.find(({ id }) => id === "browser-agent-conflict")?.status).toBe(expected)
		expect(result.blockers.some(({ id }) => id === "browser-agent-conflict")).toBe(
			expected !== "passed",
		)
	}
})

it("qualifies workspace data receipts through their native harness journey", () => {
	const id = "harness-workspace-data"
	const template = execution().runner!.testResults[0]!.assertionResults[0]!
	const evidence: Evidence = {
		...execution(),
		group: "harnesses",
		command: command("harnesses"),
		runner: {
			success: true,
			testResults: [
				{
					name: "/checkout/apps/api/test/workerd/Harnesses.workerd.ts",
					assertionResults: [{ ...template, tags: ["acceptance", id] }],
				},
			],
		},
	}
	const complete = matrix(source, [evidence])
	const cell = complete.cells.find((row) => row.id === id)
	for (const surface of surfaces) {
		expect(cell?.surfaces[surface]?.status).toBe(surface === "api" ? "passed" : "not applicable")
	}
	expect(complete.blockers.some((blocker) => blocker.id === id)).toBe(false)
	expect(matrix(source, []).blockers.some((blocker) => blocker.id === id)).toBe(true)
})

it("reports the Chrome task-start result alongside the remaining Dashboard coverage", () => {
	const base = execution()
	const test = base.runner?.testResults[0]?.assertionResults[0]
	if (test === undefined) {
		throw new Error("Expected a runner assertion.")
	}
	const browser: Evidence = {
		...base,
		group: "browser",
		command: command("browser"),
		preparation: { command: browserBuildCommand, exitCode: 0 },
		runner: {
			success: true,
			testResults: [
				{
					name: "/checkout/apps/app/test/browser-agent-journey.test.ts",
					assertionResults: [{ ...test, tags: ["acceptance", "browser-task-start"] }],
				},
			],
		},
	}
	const skipped: Evidence = {
		...browser,
		runner: {
			success: true,
			testResults: [
				{
					name: "/checkout/apps/app/test/browser-agent-journey.test.ts",
					assertionResults: [
						{ ...test, status: "skipped", tags: ["acceptance", "browser-task-start"] },
					],
				},
			],
		},
	}
	const stale = { ...browser, finishedSource: { ...source, fingerprint: "other source" } }
	const failedBuild = { ...browser, preparation: { command: browserBuildCommand, exitCode: 1 } }
	for (const [evidence, status] of [
		[[browser], "passed"],
		[[], "unverified"],
		[[skipped], "unverified"],
		[[stale], "unverified"],
		[[failedBuild], "unverified"],
	] as const) {
		const result = matrix(source, evidence)
		expect(result.cases.find(({ id }) => id === "browser-task-start")).toMatchObject({
			status,
			boundary: expect.stringContaining("bounded echo runtime"),
		})
		expect(result.blockers.some(({ id }) => id === "browser-task-start")).toBe(status !== "passed")
		expect(result.cases.find(({ id }) => id === "browser-session-admission")).toMatchObject({
			status: "unverified",
			boundary: expect.stringContaining("independent SDK reads"),
		})
		expect(result.blockers.some(({ id }) => id === "browser-session-admission")).toBe(true)
		expect(result.releaseQualified).toBe(false)
	}
})

it("credits the project interfaces only for the actions each performs", () => {
	const template = execution().runner?.testResults[0]?.assertionResults[0]
	expect(template).toBeDefined()
	const evidence: Evidence = {
		...execution(),
		group: "project",
		command: command("project"),
		runner: {
			success: true,
			testResults: [
				{
					name: "/checkout/apps/api/test/workerd/InboundIntegrations.workerd.ts",
					assertionResults: [{ ...template!, tags: ["acceptance", "connected-channel-reply"] }],
				},
				{
					name: "/checkout/apps/api/test/workerd/PiSession.workerd.ts",
					assertionResults: [
						{
							...template!,
							tags: ["acceptance", "authored-project-cli", "authored-project-mcp"],
						},
						{
							...template!,
							fullName: "independent Worker bundle boundary",
							tags: ["acceptance", "worker-bundle-boundary"],
						},
					],
				},
			],
		},
	}
	const report = matrix(source, [evidence])
	expect(report.cases.filter(({ group }) => group === "project")).toMatchObject([
		{ id: "inbound-integrations", surfaces: ["api", "cli", "sdk"], status: "unverified" },
		{ id: "connected-channel-reply", surfaces: ["api"], status: "passed" },
		{ id: "inbound-endpoint-list-mcp", surfaces: ["mcp"], status: "unverified" },
		{ id: "oauth-native-recovery", surfaces: [], status: "unverified" },
		{ id: "private-rpc-roles", surfaces: [], status: "unverified" },
		{ id: "mounted-memory-stat", surfaces: [], status: "unverified" },
		{ id: "workflow-tool-custody", surfaces: ["api"], status: "unverified" },
		{ id: "workflow-tool-dispatch-restart", surfaces: ["api"], status: "unverified" },
		{ id: "workflow-native-webhook-sources", surfaces: ["api"], status: "unverified" },
		{ id: "workflow-approval-restart", surfaces: ["api"], status: "unverified" },
		{ id: "pi-replies-only-restart", surfaces: ["api"], status: "unverified" },
		{ id: "worker-bundle-boundary", surfaces: [], status: "passed" },
		{ id: "worker-credential-bindings", surfaces: [], status: "unverified" },
		{ id: "model-request-accounting", surfaces: ["api"], status: "unverified" },
		{ id: "model-usage-clients", surfaces: ["yaml", "cli", "sdk", "mcp"], status: "unverified" },
		{ id: "authored-project-cli", surfaces: ["yaml", "cli"], status: "passed" },
		{ id: "authored-project-mcp", surfaces: ["mcp"], status: "passed" },
		{ id: "output-history-clients", surfaces: ["sdk", "cli", "mcp"], status: "unverified" },
	])
	for (const [id, owners] of [
		["connected-channel-reply", ["api"]],
		["authored-project-cli", ["cli", "yaml"]],
		["authored-project-mcp", ["mcp"]],
	] as const) {
		const cell = report.cells.find((row) => row.id === id)
		for (const surface of surfaces) {
			const owned = owners.some((owner) => owner === surface)
			expect(cell?.surfaces[surface]).toMatchObject(
				owned ? { status: "passed", cases: [id] } : { status: "not applicable" },
			)
		}
		expect(report.blockers.some((row) => row.id === id)).toBe(false)
	}
	expect(report.blockers.some(({ id }) => id === "worker-bundle-boundary")).toBe(false)
	expect(report.blockers.some(({ id }) => id === "worker-credential-bindings")).toBe(true)
	const failedProducer = matrix(source, [{ ...evidence, exitCode: 1 }])
	expect(failedProducer.cases.filter(({ group }) => group === "project")).toMatchObject(
		report.cases
			.filter(({ group }) => group === "project")
			.map(({ id }) => ({ id, status: "unverified" })),
	)
})

it("requires evidence for preserving dashboard Automation selections", () => {
	const id = "ui-automation-context"
	const report = matrix(source, [])
	const cell = report.cells.find((row) => row.id === id)
	for (const surface of surfaces) {
		expect(cell?.surfaces[surface]?.status).toBe(surface === "ui" ? "unverified" : "not applicable")
	}
	expect(report.blockers.some((row) => row.id === id)).toBe(true)
})

it("ignores untagged assertions in a full run but still requires the runner to succeed", () => {
	const run = execution()
	const file = run.runner!.testResults[0]!
	const full: Evidence = {
		...run,
		runner: {
			success: true,
			testResults: [
				{
					...file,
					assertionResults: [
						...file.assertionResults,
						{
							...file.assertionResults[0]!,
							title: "unrelated passing case",
							fullName: "unrelated passing case",
							tags: [],
						},
					],
				},
			],
		},
	}
	expect(retry([full])).toMatchObject({ status: "passed", evidence: [expect.anything()] })
	expect(
		retry([{ ...full, runner: { ...full.runner!, success: false }, exitCode: 1 }])?.status,
	).toBe("unverified")
})

it("does not qualify output history on sibling surfaces when only the installed SDK was exercised", () => {
	const journey = journeys.find(({ id }) => id === "output-history-sdk")!
	const integrity = "sha512-qualified"
	const report = matrix(
		source,
		[
			{
				...execution(),
				group: journey.group,
				command: command(journey.group),
				runner: {
					success: true,
					testResults: [
						{
							name: `/checkout/${journey.file}`,
							assertionResults: [
								{
									title: journey.id,
									fullName: journey.id,
									status: "passed",
									tags: ["acceptance", "coding-task-sdk", journey.id],
									failureMessages: [],
									meta: { candidateIntegrity: integrity },
								},
							],
						},
					],
				},
			},
		],
		{ integrity },
	)
	const history = report.cells.find(({ id }) => id === "output-history")!
	expect(report.cases.find(({ id }) => id === journey.id)?.status).toBe("passed")
	expect(history.surfaces.sdk).toEqual({
		status: "unverified",
		cases: ["output-history-clients", journey.id],
	})
	expect(history.surfaces.yaml?.status).toBe("not applicable")
	for (const surface of ["api", "cli", "mcp", "ui"] as const) {
		expect(history.surfaces[surface]?.status).toBe("unverified")
	}
	expect(report.blockers.map(({ id }) => id)).toContain("output-history")
})

it("requires a mounted-file case for the YAML surface through the installed client", () => {
	const journey = journeys.find(({ id }) => id === "file-mount-yaml")!
	const integrity = "sha512-qualified"
	const base = execution()
	const assertion = base.runner!.testResults[0]!.assertionResults[0]!
	const mountedFiles = (tags: ReadonlyArray<string>) =>
		matrix(
			source,
			[
				{
					...base,
					group: journey.group,
					command: command(journey.group),
					runner: {
						success: true,
						testResults: [
							{
								name: `/checkout/${journey.file}`,
								assertionResults: [{ ...assertion, tags, meta: { candidateIntegrity: integrity } }],
							},
						],
					},
				},
			],
			{ integrity },
		).cells.find(({ id }) => id === "file-mount")?.surfaces

	expect(mountedFiles(["acceptance", "coding-task-yaml"])?.yaml?.status).toBe("unverified")
	const verified = mountedFiles(["acceptance", "coding-task-yaml", journey.id])
	expect(verified?.yaml).toEqual({ status: "passed", cases: [journey.id] })
	for (const surface of ["api", "cli", "mcp", "sdk", "ui"] as const) {
		expect(verified?.[surface]?.status).toBe("unverified")
	}
})
