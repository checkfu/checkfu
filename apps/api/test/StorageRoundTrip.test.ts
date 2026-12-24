import { readdirSync, readFileSync } from "node:fs"
import type { SQLInputValue } from "node:sqlite"
import { ProviderCredentialId, WebhookId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import type { DoMigration } from "../src/Sqlite/Migrations.ts"
import { applyMigrations, currentSchemaVersion } from "../src/Sqlite/Migrations.ts"
import { makeOAuthAuthorizations } from "../src/Connection/OAuthAuthorizations.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeAesGcmCustodyCipher } from "../src/Connection/CustodyCipher.ts"
import { OAUTH_CLIENT_REGISTRY } from "../src/Connection/OAuthClientRegistry.ts"
import { makeOAuthClients } from "../src/Connection/OAuthClients.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeProviderCredentials } from "../src/Connection/ProviderCredentials.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"
import type { DoSql } from "../src/Sqlite/SqlStorage.ts"
import { makeWebhookDeliveryEngine } from "../src/Webhooks/WebhookDeliveryEngine.ts"
import {
	parseRunOutcome,
	parseRunPosition,
	parseRunProgress,
	parseRunTrigger,
} from "../src/Workflow/AutomationRunRecords.ts"
import { makeAutomationRunStore } from "../src/Workflow/AutomationStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"
import { MIGRATION_LISTS } from "./helpers/StorageReads.ts"

// Going back a release is safe only if the release before still runs on what this one wrote. Each
// released server's recorded storage (packages/domain/test/fixtures/server-v*.json) is opened by
// this code, then by the release before again: its migration runner must open it, and its own
// columns must still read and write in every table it had.

type Json =
	| null
	| string
	| number
	| boolean
	| ReadonlyArray<Json>
	| { readonly [key: string]: Json }

interface RecordedDatabase {
	readonly directory: string
	readonly schemaVersion: number | null
	readonly tables: Readonly<
		Record<string, { readonly sql: string; readonly rows: ReadonlyArray<Record<string, Json>> }>
	>
}

const FIXTURES = new URL("../../../packages/domain/test/fixtures/", import.meta.url)

const releases = readdirSync(FIXTURES)
	.filter((file) => /^server-v\d+\.\d+\.\d+\.json$/u.test(file))
	.map((file) => ({
		release: file.slice("server-".length, -".json".length),
		...(JSON.parse(readFileSync(new URL(file, FIXTURES), "utf8")) as {
			readonly made: Readonly<Record<string, string>>
			readonly databases: ReadonlyArray<RecordedDatabase>
		}),
	}))
	.sort((a, b) => a.release.localeCompare(b.release, "en", { numeric: true }))

/** The class a recorded database belongs to: the last part of its directory's name. */
const classOf = ({ directory }: RecordedDatabase) => directory.slice(directory.lastIndexOf("-") + 1)

type RoundTrip =
	| { readonly _tag: "Migrated"; readonly migrations: ReadonlyArray<DoMigration> }
	/** Creates its tables where they are missing each time it opens, with no version recorded. */
	| { readonly _tag: "Created"; readonly open: (sql: DoSql) => void }
	/** Keeps no table of its own. */
	| { readonly _tag: "NoTables" }
	| { readonly _tag: "NotYet"; readonly issue: string }

const migrated = (migrations: ReadonlyArray<DoMigration>): RoundTrip => ({
	_tag: "Migrated",
	migrations,
})
const notYet: RoundTrip = { _tag: "NotYet", issue: "KIR-1079" }

/** Each Durable Object class's round trip, or the issue that will add it. */
const ROUND_TRIPS = new Map<string, RoundTrip>([
	["AutomationDO", migrated(MIGRATION_LISTS.AUTOMATION)],
	["AutomationRunDO", migrated(MIGRATION_LISTS.AUTOMATION_RUN)],
	["SessionDO", migrated(MIGRATION_LISTS.SESSION)],
	["RepoLineageDO", migrated(MIGRATION_LISTS.REPO)],
	["TenantDO", migrated(MIGRATION_LISTS.TENANT)],
	["FileObjects", { _tag: "NoTables" }],
	["WebhookDeliverer", { _tag: "NoTables" }],
	[
		"Connection",
		{
			_tag: "Created",
			open: (sql) => {
				const secrets = makeSecretCustody(sql)
				makeOAuthAuthorizations(sql, makeOAuthGrantStore(sql, secrets), () => 0)
			},
		},
	],
	["PiSession", notYet],
	["SessionWorkspace", { _tag: "NoTables" }],
])

const sqlValue = (value: Json): SQLInputValue => {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const bytes = (value as Record<string, Json>)["bytes_base64"]
		if (typeof bytes === "string") {
			return Buffer.from(bytes, "base64")
		}
	}
	if (typeof value === "boolean") {
		return value ? 1 : 0
	}
	return typeof value === "string" || typeof value === "number" || value === null
		? value
		: JSON.stringify(value)
}

const userTables = (database: RecordedDatabase) =>
	Object.entries(database.tables).filter(
		([name]) => !name.startsWith("_cf_") && !name.startsWith("alchemy_"),
	)

/** Writes the release's own rows back through its own columns, as going back to it would. */
const readAndWriteBack = (
	db: ReturnType<typeof makeTestDoSql>["db"],
	database: RecordedDatabase,
) => {
	for (const [table, { rows }] of userTables(database)) {
		const columns = Object.keys(rows[0] ?? {})
		const read = db
			.prepare(
				`SELECT ${columns.length === 0 ? "*" : columns.map((column) => `"${column}"`).join(", ")} FROM "${table}"`,
			)
			.all()
		expect(read.length, table).toBeGreaterThanOrEqual(rows.length)
		for (const row of rows) {
			insertRow(db, table, row, "INSERT OR REPLACE")
		}
	}
}

const insertRow = (
	db: ReturnType<typeof makeTestDoSql>["db"],
	table: string,
	row: Record<string, Json>,
	verb: "INSERT" | "INSERT OR REPLACE",
) => {
	const columns = Object.keys(row)
	db.prepare(
		`${verb} INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
	).run(...columns.map((column) => sqlValue(row[column] ?? null)))
}

const restore = (database: RecordedDatabase) => {
	const store = makeTestDoSql()
	for (const [name, table] of userTables(database)) {
		store.db.exec(table.sql)
		for (const row of table.rows) {
			insertRow(store.db, name, row, "INSERT")
		}
	}
	return store
}

/** Each table's columns, as SQLite describes them. */
const columnsOf = (db: ReturnType<typeof makeTestDoSql>["db"]) =>
	db
		.prepare(
			'SELECT t.name AS "table", c.name, c.type, c."notnull", c.dflt_value, c.pk FROM sqlite_schema t, pragma_table_info(t.name) c WHERE t.type = \'table\' ORDER BY t.name, c.cid',
		)
		.all()

const recorded = releases.flatMap(({ release, databases }) =>
	databases.map((database) => ({ release, database, name: classOf(database) })),
)

describe("a release's storage round trips through this code and back", () => {
	it("has recorded storage to replay", () => {
		expect(recorded.length).toBeGreaterThan(0)
	})

	it("names a round trip, or the issue that will add one, for every recorded class", () => {
		expect(recorded.map(({ name }) => name).filter((name) => !ROUND_TRIPS.has(name))).toEqual([])
	})

	it("has recorded storage of every class in the newest release", () => {
		const names = new Set(releases.at(-1)?.databases.map(classOf))
		expect([...ROUND_TRIPS.keys()].filter((name) => !names.has(name))).toEqual([])
	})

	for (const { release, database, name } of recorded) {
		const roundTrip = ROUND_TRIPS.get(name)
		if (roundTrip?._tag === "NoTables") {
			it(`${name} of server ${release} keeps no table of its own`, () => {
				expect(userTables(database)).toEqual([])
			})
		}
		if (roundTrip?._tag === "Created") {
			it(`${name} of server ${release}: this code opens it, and ${release} reads and writes it again`, () => {
				const store = restore(database)
				try {
					roundTrip.open(store.sql)
					readAndWriteBack(store.db, database)
				} finally {
					store.close()
				}
			})
		}
		if (roundTrip?._tag !== "Migrated") {
			continue
		}
		it(`${name} of server ${release}: this code migrates it, and ${release} opens, reads and writes it again`, () => {
			const list = roundTrip.migrations
			const before = database.schemaVersion ?? 0
			const store = restore(database)
			const fresh = makeTestDoSql()
			try {
				expect(currentSchemaVersion(store.sql)).toBe(before)
				expect(applyMigrations(store.sql, list).currentVersion).toBe(list.length)
				applyMigrations(fresh.sql, list)
				expect(columnsOf(store.db)).toEqual(columnsOf(fresh.db))

				expect(() => applyMigrations(store.sql, list.slice(0, before))).not.toThrow()
				readAndWriteBack(store.db, database)
			} finally {
				store.close()
				fresh.close()
			}
		})
	}
})

// Releases before v0.0.9 were recorded without these records.
describe.each(releases.filter(({ made }) => made["finished_run"] !== undefined))(
	"this code reads the records of server $release",
	({ made, databases }) => {
		const id = (name: string) => made[name] ?? ""
		const holding = (className: string, text: string) => {
			const database = databases.find(
				(candidate) => classOf(candidate) === className && JSON.stringify(candidate).includes(text),
			)
			if (database === undefined) {
				throw new Error(`No ${className} holds ${text}.`)
			}
			return database
		}
		// The key RecordStorage.workerd.ts gives the server it records.
		const cipher = makeAesGcmCustodyCipher({ keys: ["recorded-storage-key"] })
		const workspace = WorkspaceId.make("ws_default")

		it.each([
			["finished_run", "completed", "shelf 7"],
			["waiting_run", "waiting", undefined],
		] as const)("reads the %s whole", (name, status, result) => {
			const database = holding("AutomationRunDO", `"run_id":"${id(name)}"`)
			const { sql, close } = restore(database)
			try {
				const store = makeAutomationRunStore(sql)
				const run = store.getRun()
				const details = store.getDetails()
				expect(run).toMatchObject({ runId: id(name), status })
				expect(parseRunTrigger(run?.triggerJson ?? "")).toMatchObject(
					JSON.parse(run?.triggerJson ?? ""),
				)
				expect(parseRunPosition(details.position_json)).toEqual(JSON.parse(details.position_json))
				expect(parseRunProgress(details.progress_json)).toEqual(JSON.parse(details.progress_json))
				expect(parseRunOutcome(run?.outputsJson ?? "")?.result).toBe(result)
			} finally {
				close()
			}
		})

		it("reads and opens the credentials", async () => {
			const provider = restore(holding("Connection", id("provider_credential")))
			const clients = restore(holding("Connection", id("oauth_client")))
			const vault = restore(holding("Connection", id("credential")))
			try {
				const sent: Array<string | null> = []
				const network = async (request: RequestInfo | URL, init?: RequestInit) => {
					sent.push(new Request(request, init).headers.get("authorization"))
					return new Response("{}")
				}
				const credentials = makeProviderCredentials(provider.sql, network, Date.now, {
					cipher,
					scope: PROVIDER_CREDENTIAL_REGISTRY,
				})
				const credentialId = ProviderCredentialId.make(id("provider_credential"))
				expect(credentials.get(credentialId, workspace)).toMatchObject({
					provider: "openai",
					display_name: "Library models",
					metadata: { team: "library" },
				})
				await credentials.dispatch(
					credentialId,
					"openai",
					new Request("https://api.openai.com/v1/responses", { method: "POST", body: "{}" }),
				)
				expect(sent).toEqual(["Bearer reading-list-provider-key"])

				const { data } = makeOAuthClients(clients.sql, Date.now, {
					cipher,
					scope: OAUTH_CLIENT_REGISTRY,
				}).list(workspace, null, 10, null)
				expect(data).toMatchObject([
					{ id: id("oauth_client"), service: "github", client_id: "reading-list-app" },
				])

				const secrets = makeSecretCustody(vault.sql, undefined, { cipher, scope: id("vault") })
				expect(secrets.read(id("credential"))).toMatchObject({ token: "reading-list-token" })
			} finally {
				provider.close()
				clients.close()
				vault.close()
			}
		})

		it("reads the queued webhook deliveries", async () => {
			const entries =
				holding("WebhookDeliverer", "session.status_idled").tables["_cf_KV"]?.rows ?? []
			const storage = makeMemoryObjectStorage()
			const engine = makeWebhookDeliveryEngine(WebhookId.make(id("webhook")), storage)
			const { data, nextAlarmAt } = await Effect.runPromise(
				Effect.gen(function* () {
					yield* storage.put(
						Object.fromEntries(entries.map(({ key, value }) => [String(key), value])),
					)
					const page = yield* engine.listDeliveries({})
					return { data: page.data, nextAlarmAt: yield* engine.nextAlarmAt }
				}),
			)
			expect(data).toHaveLength(entries.filter(({ key }) => String(key).startsWith("wd/d/")).length)
			expect(data.map(({ status }) => status)).toEqual(data.map(() => "pending"))
			expect(nextAlarmAt).toBe(Math.min(...data.map((row) => row.next_attempt_at ?? 0)))
		})
	},
)
