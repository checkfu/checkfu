import { webhooks } from "@checkfu/integrations/webhooks"
import type {
	InboundBinding as BindingSchema,
	InboundBindingPage as BindingPageSchema,
	InboundSetup as SetupSchema,
} from "@checkfu/sdk/Schemas"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Select } from "@checkfu/ui/input"
import { PageHeader } from "@checkfu/ui/page-header"
import {
	infiniteQueryOptions,
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { useRef, useState } from "react"
import { deploymentApiUrl } from "../api.ts"
import { Confirm } from "../confirm.tsx"
import { incomingAutomationChoices } from "../incoming-automation.ts"
import { useAction } from "../use-action.ts"

const bindingsPath = "/v1/inbound_bindings"
type InboundBinding = typeof BindingSchema.Encoded
type InboundBindingPage = typeof BindingPageSchema.Encoded
type InboundSetup = typeof SetupSchema.Encoded
const sources = {
	webhook: "Signed webhook",
	discord: "Discord",
	github: webhooks.github.name,
	linear: webhooks.linear.name,
	notion: webhooks.notion.name,
} as const satisfies Record<InboundBinding["type"], string>

function isSource(source: string): source is InboundBinding["type"] {
	return Object.hasOwn(sources, source)
}

interface InboundWireObject {
	readonly id?: unknown
	readonly path?: unknown
	readonly type?: unknown
	readonly deployment_id?: unknown
	readonly signing_secret?: unknown
	readonly event?: unknown
	readonly source_account?: unknown
	readonly needs_signing_secret?: unknown
	readonly data?: unknown
	readonly next_cursor?: unknown
	readonly status?: unknown
	readonly verification_token?: unknown
}

function isRecord(value: unknown): value is InboundWireObject {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isBinding(value: unknown): value is InboundBinding {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		/^inb_[0-9a-f]{24}$/u.test(value.id) &&
		value.path === `/v1/incoming/${value.id}` &&
		typeof value.type === "string" &&
		isSource(value.type) &&
		typeof value.deployment_id === "string" &&
		(value.signing_secret === undefined || typeof value.signing_secret === "string")
	)
}

function isBindingSummary(value: unknown): value is InboundBindingPage["data"][number] {
	return (
		isRecord(value) &&
		!("signing_secret" in value) &&
		(value.event === undefined || typeof value.event === "string") &&
		(value.source_account === undefined || typeof value.source_account === "string") &&
		(value.needs_signing_secret === undefined || typeof value.needs_signing_secret === "boolean") &&
		isBinding(value)
	)
}

function isBindingPage(value: unknown): value is InboundBindingPage {
	return (
		isRecord(value) &&
		Array.isArray(value.data) &&
		value.data.every(isBindingSummary) &&
		(value.next_cursor === null || typeof value.next_cursor === "string")
	)
}

function isSetup(value: unknown): value is InboundSetup {
	if (!isRecord(value)) {
		return false
	}
	if (value.status === "awaiting_confirmation") {
		return typeof value.verification_token === "string"
	}
	return (
		value.verification_token === undefined &&
		(value.status === "awaiting_challenge" ||
			value.status === "expired" ||
			value.status === "ready")
	)
}

async function request(path: string, init?: RequestInit): Promise<Response> {
	const response = await fetch(path, {
		...init,
		cache: "no-store",
		mode: "same-origin",
		redirect: "error",
	})
	if (!response.ok) {
		throw new Error(`The integration request failed (${response.status}).`)
	}
	return response
}

async function readResponse<A>(
	response: Response,
	check: (body: unknown) => body is A,
): Promise<A> {
	const body: unknown = await response.json().catch(() => null)
	if (check(body)) {
		return body
	}
	throw new Error("The server returned an invalid integration response.")
}

const bindingPages = infiniteQueryOptions({
	queryKey: ["incoming-endpoints"],
	initialPageParam: null as string | null,
	queryFn: async ({ pageParam, signal }) => {
		const query = pageParam === null ? "" : `?cursor=${encodeURIComponent(pageParam)}`
		return readResponse(await request(bindingsPath + query, { signal }), isBindingPage)
	},
	getNextPageParam: (page) => page.next_cursor ?? undefined,
})

const json = (value: Readonly<Record<string, FormDataEntryValue>>): RequestInit => ({
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify(value),
})

export function IntegrationsPage() {
	const query = useInfiniteQuery(bindingPages)
	const refresh = useQueryClient()
	const api = useQuery({
		queryKey: ["deployment-api-url"],
		queryFn: deploymentApiUrl,
		retry: false,
	})
	const [created, setCreated] = useState<InboundBinding | null>(null)
	const [revoking, setRevoking] = useState<string | null>(null)
	const revoke = useAction(async (id: string) => {
		await request(`${bindingsPath}/${id}`, { method: "DELETE" })
		if (created?.id === id) {
			setCreated(null)
		}
		setRevoking(null)
		await refresh.invalidateQueries({ queryKey: bindingPages.queryKey })
	})
	const rows = query.data?.pages.flatMap((page) => page.data) ?? []

	return (
		<section className="max-w-3xl space-y-6">
			<PageHeader
				title="Integrations"
				description="Receive events and Discord commands. Manage model keys and tool connections in Vaults."
				actions={
					<Button asChild variant="outline" size="sm">
						<Link to="/vaults">Vaults</Link>
					</Button>
				}
			/>
			<EndpointForm
				onCreate={async (binding) => {
					setCreated(binding)
					await refresh.invalidateQueries({ queryKey: bindingPages.queryKey })
				}}
			/>
			{created === null ? null : (
				<div className="space-y-3 rounded-lg border p-4">
					<h2 className="text-sm font-medium">{sources[created.type]} endpoint created</h2>
					<Field label="Endpoint URL">
						<Input
							readOnly
							value={api.data === undefined ? created.path : new URL(created.path, api.data).href}
						/>
					</Field>
					{created.signing_secret === undefined ? null : (
						<Field
							label="Signing secret"
							description="Copy this value to the sender before closing."
						>
							<Input
								readOnly
								value={created.signing_secret}
								autoComplete="off"
								spellCheck={false}
							/>
						</Field>
					)}
					<Button type="button" size="sm" variant="outline" onClick={() => setCreated(null)}>
						Done
					</Button>
				</div>
			)}
			{api.isError ? (
				<Callout tone="error">
					Use your public Checkfu API URL with the endpoint path shown here.
				</Callout>
			) : null}
			<section className="space-y-3" aria-label="Incoming endpoints">
				<h2 className="text-sm font-medium">Incoming endpoints</h2>
				{query.isPending ? <p role="status">Loading endpoints…</p> : null}
				{query.isError ? <Callout tone="error">Could not load incoming endpoints.</Callout> : null}
				{query.isSuccess && rows.length === 0 ? (
					<p className="text-sm text-muted-foreground">No incoming endpoints.</p>
				) : null}
				{revoke.error === undefined ? null : <Callout tone="error">{revoke.error}</Callout>}
				{rows.map((binding) => (
					<div key={binding.id} className="space-y-3 rounded-lg border p-4">
						<div className="flex items-center justify-between gap-4">
							<div className="text-sm">
								<span className="font-medium">{sources[binding.type]}</span>
								{binding.event === undefined ? null : <> · {binding.event}</>}
								{" · "}
								<Link
									className="underline"
									to="/automations/$automationId"
									params={{ automationId: binding.deployment_id }}
								>
									Automation
								</Link>
							</div>
							<Button variant="outline" size="sm" onClick={() => setRevoking(binding.id)}>
								Revoke
							</Button>
						</div>
						<Field label="Endpoint URL">
							<Input
								readOnly
								value={api.data === undefined ? binding.path : new URL(binding.path, api.data).href}
							/>
						</Field>
						{binding.source_account === undefined ? null : (
							<p className="break-all font-mono text-xs text-muted-foreground">
								{binding.source_account}
							</p>
						)}
						{binding.type === "linear" ? (
							<LinearSetup
								bindingId={binding.id}
								needsSecret={binding.needs_signing_secret === true}
								onSave={() => refresh.invalidateQueries({ queryKey: bindingPages.queryKey })}
							/>
						) : null}
						{binding.type === "notion" ? <NotionSetup bindingId={binding.id} /> : null}
						{revoking === binding.id ? (
							<Confirm
								label="Revoke endpoint"
								pending={revoke.pending}
								onCancel={() => setRevoking(null)}
								onConfirm={() => revoke.run(binding.id)}
							>
								Revoke this endpoint? It will stop accepting deliveries.
							</Confirm>
						) : null}
					</div>
				))}
				{query.hasNextPage ? (
					<Button
						variant="outline"
						size="sm"
						disabled={query.isFetchingNextPage}
						onClick={() => void query.fetchNextPage()}
					>
						More endpoints
					</Button>
				) : null}
			</section>
		</section>
	)
}

function EndpointForm({
	onCreate,
}: {
	readonly onCreate: (binding: InboundBinding) => Promise<void>
}) {
	const [source, setSource] = useState<InboundBinding["type"]>("webhook")
	const form = useRef<HTMLFormElement>(null)
	const choices = useQuery(incomingAutomationChoices)
	const create = useAction(async () => {
		const element = form.current
		if (element === null) {
			return
		}
		const fields = new FormData(element)
		const response = await request(
			bindingsPath,
			json({
				type: source,
				...Object.fromEntries(fields),
			}),
		)
		const binding = await readResponse(response, isBinding)
		element.reset()
		await onCreate(binding)
	})
	const events = source === "webhook" || source === "discord" ? [] : webhooks[source].events
	return (
		<form
			ref={form}
			className="max-w-xl rounded-lg border p-4"
			onSubmit={(event) => {
				event.preventDefault()
				create.run()
			}}
		>
			<fieldset disabled={create.pending} className="space-y-3">
				<h2 className="text-sm font-medium">Add an incoming endpoint</h2>
				<Field label="Source">
					<Select
						value={source}
						onChange={(event) => {
							const value = event.currentTarget.value
							if (isSource(value)) {
								setSource(value)
							}
						}}
					>
						{Object.entries(sources).map(([type, name]) => (
							<option key={type} value={type}>
								{name}
							</option>
						))}
					</Select>
				</Field>
				<Field label="Automation ID" description="Choose an automation or paste its ID.">
					<Input name="deployment_id" list="incoming-automation-ids" required />
				</Field>
				<datalist id="incoming-automation-ids">
					{choices.data?.data
						.filter((item) => item.status === "active" && item.archived_at === null)
						.map((item) => (
							<option key={item.id} value={item.id}>
								{item.name}
							</option>
						))}
				</datalist>
				{events.length === 0 ? null : (
					<Field label="Event">
						<Select name="event" key={source} required>
							{events.map((event) => (
								<option key={event} value={event}>
									{event}
								</option>
							))}
						</Select>
					</Field>
				)}
				{source === "github" ? <EndpointField name="repository_id" label="Repository ID" /> : null}
				{source === "linear" ? (
					<EndpointField name="organization_id" label="Organization ID" />
				) : null}
				{source === "notion" ? <EndpointField name="workspace_id" label="Workspace ID" /> : null}
				{source === "discord" ? (
					<>
						<EndpointField name="application_id" label="Application ID" />
						<EndpointField name="guild_id" label="Server ID" />
						<EndpointField name="channel_id" label="Channel ID" />
						<EndpointField name="public_key" label="Application public key" />
					</>
				) : null}
				{create.error === undefined ? null : <Callout tone="error">{create.error}</Callout>}
				<Button type="submit" size="sm">
					{create.pending ? "Creating…" : "Create endpoint"}
				</Button>
			</fieldset>
		</form>
	)
}

function EndpointField({ name, label }: { readonly name: string; readonly label: string }) {
	return (
		<Field label={label}>
			<Input name={name} autoComplete="off" required />
		</Field>
	)
}

function LinearSetup({
	bindingId,
	needsSecret,
	onSave,
}: {
	readonly bindingId: string
	readonly needsSecret: boolean
	readonly onSave: () => Promise<void>
}) {
	const input = useRef<HTMLInputElement>(null)
	const save = useAction(async () => {
		const field = input.current
		if (field === null) {
			return
		}
		await request(`${bindingsPath}/${bindingId}/signing_secret`, {
			...json({ signing_secret: field.value }),
			method: "PUT",
		})
		field.value = ""
		await onSave()
	})
	return (
		<details open={needsSecret}>
			<summary className="cursor-pointer text-sm">
				{needsSecret ? "Set signing secret" : "Replace signing secret"}
			</summary>
			<form
				className="mt-3 space-y-3"
				onSubmit={(event) => {
					event.preventDefault()
					save.run()
				}}
			>
				<Field
					label="Linear signing secret"
					description="Create the webhook with this URL in Linear, then copy the secret from its settings."
				>
					<Input
						ref={input}
						type="password"
						autoComplete="new-password"
						required
						minLength={16}
						maxLength={512}
					/>
				</Field>
				{save.error === undefined ? null : <Callout tone="error">{save.error}</Callout>}
				<Button type="submit" variant="outline" size="sm" disabled={save.pending}>
					Save secret
				</Button>
			</form>
		</details>
	)
}

function NotionSetup({ bindingId }: { readonly bindingId: string }) {
	const [setup, setSetup] = useState<InboundSetup | null>(null)
	const path = `${bindingsPath}/${bindingId}`
	const read = useAction(async () => {
		setSetup(await readResponse(await request(path + "/setup"), isSetup))
	})
	const token = setup?.verification_token
	const confirm = useAction(async () => {
		if (token === undefined) {
			return
		}
		await request(path + "/confirm", json({ verification_token: token }))
		setSetup({ status: "ready" })
	})
	return (
		<div className="space-y-3">
			{setup?.status === "ready" ? (
				<p role="status" className="text-sm">
					Verified
				</p>
			) : (
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={read.pending}
					onClick={() => read.run()}
				>
					Check Notion setup
				</Button>
			)}
			{setup?.status === "awaiting_challenge" ? (
				<p role="status" className="text-sm">
					Create the subscription in Notion using the endpoint URL above.
				</p>
			) : null}
			{setup?.status === "expired" ? (
				<p role="status" className="text-sm">
					Setup expired. Create a new endpoint to retry.
				</p>
			) : null}
			{token === undefined ? null : (
				<>
					<Field
						label="Notion verification token"
						description="Copy the token into Notion’s verification dialog, then confirm here."
					>
						<Input readOnly value={token} autoComplete="off" spellCheck={false} />
					</Field>
					<Button size="sm" disabled={confirm.pending} onClick={() => confirm.run()}>
						Confirm verified in Notion
					</Button>
					<Button size="sm" variant="ghost" onClick={() => setSetup(null)}>
						Hide token
					</Button>
				</>
			)}
			{read.error === undefined ? null : <Callout tone="error">{read.error}</Callout>}
			{confirm.error === undefined ? null : <Callout tone="error">{confirm.error}</Callout>}
		</div>
	)
}
