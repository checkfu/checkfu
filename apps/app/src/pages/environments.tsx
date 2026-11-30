import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { Input, Select, Textarea } from "@checkfu/ui/input"
import { DEFAULT_ENVIRONMENT_CONFIG } from "@checkfu/sdk/EnvironmentDefaults"
import type {
	EnvironmentConfig,
	EnvironmentNetworking,
	EnvironmentSetup,
} from "@checkfu/sdk/Schemas"
import type { JsonEnvironment } from "@checkfu/sdk/client"
import type { UpdateEnvironmentBody } from "@checkfu/sdk/Api"
import { Description, DescriptionList, PageHeader } from "@checkfu/ui/page-header"
import { DataTable } from "@checkfu/ui/table"
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query"
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router"
import { PlusIcon } from "lucide-react"
import { useState } from "react"
import type * as React from "react"
import { Pager } from "../pager.tsx"
import { ApiError, checkfu } from "../api.ts"
import { environmentQuery, environmentsPage, present } from "../queries.ts"
import { LifecycleStatus } from "../status.tsx"
import { ActionReceipt } from "../action-receipt.tsx"
import { useAction, useSubmissionKey } from "../use-action.ts"

const list = getRouteApi("/_app/environments/")
const detail = getRouteApi("/_app/environments/$environmentId")
const invalidates = [["environments"]] as const

interface NetworkingDraft {
	readonly type: EnvironmentNetworking["type"]
	readonly hosts: ReadonlyArray<{ readonly key: number; readonly value: string }>
	readonly mcp: boolean
	readonly packageManagers: boolean
}

interface SetupDraft {
	readonly apt: string
	readonly npm: string
	readonly pip: string
	readonly script: string
}

interface EnvironmentDraft {
	readonly name: string
	readonly description: string
	readonly network: NetworkingDraft
	readonly setup: SetupDraft
}

const MANAGERS = [
	{ key: "apt", label: "apt packages", example: "ripgrep" },
	{ key: "npm", label: "npm packages", example: "@scope/cli@1.2.3" },
	{ key: "pip", label: "pip packages", example: "httpie==3.2.4" },
] as const
const SETUP_FIELDS = [...MANAGERS, { key: "script", label: "Setup script" }] as const
type SetupField = keyof SetupDraft
type SetupChoice = "saved" | "draft"
interface SetupConflict {
	readonly key: SetupField
	readonly label: string
	readonly saved: string
	readonly draft: string
}

const EMPTY_SETUP: SetupDraft = { apt: "", npm: "", pip: "", script: "" }

const setupDraft = (setup: EnvironmentSetup | undefined): SetupDraft => ({
	apt: (setup?.packages?.apt ?? []).join("\n"),
	npm: (setup?.packages?.npm ?? []).join("\n"),
	pip: (setup?.packages?.pip ?? []).join("\n"),
	script: setup?.script ?? "",
})

const packageLines = (text: string): ReadonlyArray<string> =>
	text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "")

const setupInput = (draft: SetupDraft): EnvironmentSetup | undefined => {
	const packages = Object.fromEntries(
		MANAGERS.flatMap(({ key }) => {
			const names = packageLines(draft[key])
			return names.length === 0 ? [] : [[key, names]]
		}),
	)
	const script = draft.script.trim() === "" ? undefined : draft.script
	const hasPackages = Object.keys(packages).length > 0
	if (!hasPackages && script === undefined) {
		return undefined
	}
	return {
		...(hasPackages ? { packages } : {}),
		...(script === undefined ? {} : { script }),
	}
}

const sameSetup = (left: EnvironmentSetup | undefined, right: EnvironmentSetup | undefined) =>
	JSON.stringify(left ?? null) === JSON.stringify(right ?? null)

const configInput = (
	networking: EnvironmentNetworking,
	setup: EnvironmentSetup | undefined,
): EnvironmentConfig => ({
	type: "cloud",
	networking,
	...(setup === undefined ? {} : { setup }),
})

const networkDraft = (network: EnvironmentNetworking): NetworkingDraft => ({
	type: network.type,
	hosts:
		network.type === "limited" ? network.allowed_hosts.map((value, key) => ({ key, value })) : [],
	mcp: network.type === "limited" && network.allow_mcp_servers,
	packageManagers: network.type === "limited" && network.allow_package_managers,
})

const hostValues = (hosts: NetworkingDraft["hosts"]): ReadonlyArray<string> =>
	hosts.map(({ value }) => value).filter((value) => value !== "")

const sameHosts = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
	left.length === right.length && left.every((host, index) => host === right[index])

const networkInput = (draft: NetworkingDraft): EnvironmentNetworking =>
	draft.type === "unrestricted"
		? { type: "unrestricted" }
		: {
				type: "limited",
				allow_mcp_servers: draft.mcp,
				allow_package_managers: draft.packageManagers,
				allowed_hosts: hostValues(draft.hosts),
			}

const draftOf = (environment: JsonEnvironment): EnvironmentDraft => ({
	name: environment.name,
	description: environment.description ?? "",
	network: networkDraft(environment.config.networking),
	setup: setupDraft(environment.config.setup),
})

const reviewedField = <A,>(draft: A, base: A, current: A): A => (draft === base ? current : draft)

const rebaseNetwork = (
	draft: NetworkingDraft,
	base: NetworkingDraft,
	current: NetworkingDraft,
): NetworkingDraft => {
	const hostsChanged = !sameHosts(hostValues(draft.hosts), hostValues(base.hosts))
	if (draft.type !== current.type) {
		const changed =
			draft.type !== base.type ||
			(draft.type === "limited" &&
				(hostsChanged || draft.mcp !== base.mcp || draft.packageManagers !== base.packageManagers))
		return changed ? draft : current
	}
	if (draft.type === "unrestricted") {
		return current
	}
	return {
		type: current.type,
		hosts: hostsChanged ? draft.hosts : current.hosts,
		mcp: reviewedField(draft.mcp, base.mcp, current.mcp),
		packageManagers: reviewedField(
			draft.packageManagers,
			base.packageManagers,
			current.packageManagers,
		),
	}
}

const rebaseDraft = (
	draft: EnvironmentDraft,
	base: EnvironmentDraft,
	current: EnvironmentDraft,
	keepSavedSetup: ReadonlyArray<SetupField>,
): EnvironmentDraft => {
	const normalizedDraft = setupDraft(setupInput(draft.setup))
	const normalizedBase = setupDraft(setupInput(base.setup))
	const setupValue = (key: SetupField) =>
		keepSavedSetup.includes(key) || normalizedDraft[key] === normalizedBase[key]
			? current.setup[key]
			: draft.setup[key]
	return {
		name: reviewedField(draft.name, base.name, current.name),
		description: reviewedField(draft.description, base.description, current.description),
		network: rebaseNetwork(draft.network, base.network, current.network),
		setup: {
			apt: setupValue("apt"),
			npm: setupValue("npm"),
			pip: setupValue("pip"),
			script: setupValue("script"),
		},
	}
}

const setupConflictsOf = (
	draft: SetupDraft,
	base: SetupDraft,
	saved: SetupDraft,
): Array<SetupConflict> => {
	const normalizedDraft = setupDraft(setupInput(draft))
	const normalizedBase = setupDraft(setupInput(base))
	const normalizedSaved = setupDraft(setupInput(saved))
	return SETUP_FIELDS.flatMap(({ key, label }) =>
		normalizedDraft[key] !== normalizedBase[key] &&
		normalizedSaved[key] !== normalizedBase[key] &&
		normalizedDraft[key] !== normalizedSaved[key]
			? [{ key, label, saved: normalizedSaved[key], draft: normalizedDraft[key] }]
			: [],
	)
}

function EnvironmentFields({
	draft,
	onChange,
}: {
	readonly draft: EnvironmentDraft
	readonly onChange: (draft: EnvironmentDraft) => void
}): React.JSX.Element {
	const network = draft.network
	return (
		<>
			<Field label="Name">
				<Input
					required
					value={draft.name}
					onChange={(event) => onChange({ ...draft, name: event.target.value })}
				/>
			</Field>
			<Field label="Description">
				<Input
					value={draft.description}
					onChange={(event) => onChange({ ...draft, description: event.target.value })}
				/>
			</Field>
			<div className="space-y-4 border-t pt-4">
				<Field label="Network access">
					<Select
						value={network.type}
						onChange={(event) =>
							onChange({
								...draft,
								network: {
									...network,
									type: event.target.value === "limited" ? "limited" : "unrestricted",
								},
							})
						}
					>
						<option value="unrestricted">Unrestricted (default)</option>
						<option value="limited">Limited</option>
					</Select>
				</Field>
				{network.type === "limited" ? (
					<>
						<fieldset className="min-w-0 space-y-2">
							<legend className="text-sm font-medium">Allowed hosts</legend>
							{network.hosts.map((host, index) => (
								<div key={host.key} className="flex items-start gap-2">
									<Textarea
										aria-label={`Allowed host ${index + 1}`}
										className="font-mono"
										rows={1}
										value={host.value}
										onChange={(event) => {
											const value = event.target.value
											onChange({
												...draft,
												network: {
													...network,
													hosts: network.hosts.map((entry) =>
														entry.key === host.key ? { ...entry, value } : entry,
													),
												},
											})
										}}
									/>
									<Button
										type="button"
										size="sm"
										variant="outline"
										aria-label={`Remove allowed host ${index + 1}`}
										onClick={() =>
											onChange({
												...draft,
												network: {
													...network,
													hosts: network.hosts.filter((entry) => entry.key !== host.key),
												},
											})
										}
									>
										Remove
									</Button>
								</div>
							))}
							<Button
								type="button"
								size="sm"
								variant="outline"
								onClick={() =>
									onChange({
										...draft,
										network: {
											...network,
											hosts: [
												...network.hosts,
												{ key: (network.hosts.at(-1)?.key ?? -1) + 1, value: "" },
											],
										},
									})
								}
							>
								Add host
							</Button>
						</fieldset>
						<label className="flex items-center gap-2 text-sm">
							<input
								type="checkbox"
								checked={network.mcp}
								onChange={(event) =>
									onChange({ ...draft, network: { ...network, mcp: event.target.checked } })
								}
							/>
							Allow MCP servers
						</label>
						<label className="flex items-center gap-2 text-sm">
							<input
								type="checkbox"
								checked={network.packageManagers}
								onChange={(event) =>
									onChange({
										...draft,
										network: { ...network, packageManagers: event.target.checked },
									})
								}
							/>
							Allow package managers
						</label>
					</>
				) : null}
			</div>
			<SetupFields draft={draft} onChange={onChange} />
		</>
	)
}

function SetupFields({
	draft,
	onChange,
}: {
	readonly draft: EnvironmentDraft
	readonly onChange: (draft: EnvironmentDraft) => void
}): React.JSX.Element {
	const setup = draft.setup
	const blocked =
		draft.network.type === "limited" &&
		!draft.network.packageManagers &&
		MANAGERS.some(({ key }) => packageLines(setup[key]).length > 0)
	return (
		<div className="space-y-4 border-t pt-4">
			<p className="text-control text-muted-foreground">
				Installed as root each time a session&rsquo;s machine starts, including after it wakes from
				sleep, before the agent&rsquo;s first command. Packages install first, then the script runs.
			</p>
			{MANAGERS.map(({ key, label, example }) => (
				<Field key={key} label={label} description={`One per line, such as ${example}.`}>
					<Textarea
						aria-label={label}
						className="font-mono"
						rows={2}
						value={setup[key]}
						onChange={(event) =>
							onChange({ ...draft, setup: { ...setup, [key]: event.target.value } })
						}
					/>
				</Field>
			))}
			{blocked ? (
				<Callout tone="error">
					This environment&rsquo;s network blocks package managers, so these packages cannot
					install. Allow package managers, or remove the packages.
				</Callout>
			) : null}
			<Field label="Setup script" description="Bash, run after the packages install.">
				<Textarea
					aria-label="Setup script"
					className="font-mono"
					rows={4}
					value={setup.script}
					onChange={(event) =>
						onChange({ ...draft, setup: { ...setup, script: event.target.value } })
					}
				/>
			</Field>
		</div>
	)
}

export function EnvironmentsPage(): React.JSX.Element {
	const search = list.useSearch()
	const page = useSuspenseQuery(environmentsPage(search.page)).data
	return (
		<>
			<PageHeader
				title="Environments"
				description="Where a session runs, and what its network may reach."
				actions={
					<Button size="sm" asChild>
						<Link to="/environments/new">
							<PlusIcon /> New environment
						</Link>
					</Button>
				}
			/>
			<DataTable
				rows={page.data}
				rowKey={(environment) => environment.id}
				empty="No environments yet."
				columns={[
					{
						key: "name",
						header: "Name",
						cell: (environment) => (
							<Link
								to="/environments/$environmentId"
								params={{ environmentId: environment.id }}
								className="hover:underline"
							>
								{environment.name}
							</Link>
						),
					},
					{
						key: "id",
						header: "ID",
						cell: (environment) => shortId(environment.id),
						className: "font-mono text-xs text-muted-foreground",
					},
					{
						key: "network",
						header: "Network",
						cell: (environment) => environment.config.networking.type,
					},
					{
						key: "status",
						header: "Status",
						cell: (environment) => <LifecycleStatus resource={environment} />,
					},
					{
						key: "updated",
						header: "Updated",
						cell: (environment) => timeAgo(environment.updated_at),
						className: "text-muted-foreground",
					},
				]}
			/>
			<Pager next={page.next_page} paged={search.page !== undefined} />
		</>
	)
}

export function NewEnvironmentPage(): React.JSX.Element {
	const navigate = useNavigate()
	const [draft, setDraft] = useState<EnvironmentDraft>(() => ({
		name: "",
		description: "",
		network: networkDraft(DEFAULT_ENVIRONMENT_CONFIG.networking),
		setup: EMPTY_SETUP,
	}))
	const createKey = useSubmissionKey()
	const create = useAction(
		async () => {
			const body = {
				name: draft.name.trim(),
				description: draft.description === "" ? null : draft.description,
				config: configInput(networkInput(draft.network), setupInput(draft.setup)),
			}
			const environment = await checkfu.environments.create(body, createKey.keyFor(body))
			createKey.settle()
			return environment
		},
		{
			invalidates,
			then: (environment) =>
				void navigate({
					to: "/environments/$environmentId",
					params: { environmentId: environment.id },
				}),
		},
	)
	return (
		<>
			<ActionReceipt
				receipt={create.receipt}
				href={(id) => `/environments/${encodeURIComponent(id)}`}
			/>
			<PageHeader
				title="New environment"
				breadcrumb={<Link to="/environments">Environments</Link>}
			/>
			<form
				className="max-w-2xl"
				onSubmit={(event) => {
					event.preventDefault()
					create.run()
				}}
			>
				<fieldset disabled={create.blocked} className="min-w-0 space-y-4">
					<EnvironmentFields draft={draft} onChange={setDraft} />
					{create.receipt !== undefined || create.error === undefined ? null : (
						<Callout tone="error">{create.error}</Callout>
					)}
					<Button type="submit" disabled={create.blocked}>
						Create environment
					</Button>
				</fieldset>
			</form>
		</>
	)
}

export function EnvironmentPage(): React.JSX.Element {
	const { environmentId } = detail.useParams()
	const environment = present(useSuspenseQuery(environmentQuery(environmentId)))
	return <EnvironmentView key={environment.id} environment={environment} />
}

export function EnvironmentView({
	environment,
}: {
	readonly environment: JsonEnvironment
}): React.JSX.Element {
	const [editing, setEditing] = useState(false)
	const archive = useAction(checkfu.environments.archive, { invalidates })
	return (
		<>
			<ActionReceipt receipt={archive.receipt} onVisible={archive.confirmReceipt} />
			<PageHeader
				title={environment.name}
				id={environment.id}
				breadcrumb={<Link to="/environments">Environments</Link>}
				accessory={<LifecycleStatus resource={environment} />}
				description={environment.description ?? undefined}
				actions={
					environment.archived_at === null && !editing ? (
						<>
							<Button
								variant="outline"
								size="sm"
								disabled={archive.blocked}
								onClick={() => setEditing(true)}
							>
								Edit
							</Button>
							<Button
								variant="destructive"
								size="sm"
								disabled={archive.blocked}
								onClick={() => archive.run(environment.id, environment.version)}
							>
								Archive
							</Button>
						</>
					) : undefined
				}
			/>
			{archive.receipt !== undefined || archive.error === undefined ? null : (
				<Callout tone="error">{archive.error}</Callout>
			)}
			{editing ? (
				<EnvironmentEditor current={environment} onClose={() => setEditing(false)} />
			) : (
				<DescriptionList>
					<NetworkDetails network={environment.config.networking} />
					<SetupDetails setup={environment.config.setup} />
					<Description label="Version">v{environment.version}</Description>
					<Description label="Created">{timeAgo(environment.created_at)}</Description>
				</DescriptionList>
			)}
		</>
	)
}

function NetworkDetails({
	network,
}: {
	readonly network: EnvironmentNetworking
}): React.JSX.Element {
	return (
		<>
			<Description label="Network">{network.type}</Description>
			{network.type === "limited" ? (
				<>
					<Description label="Allowed hosts">
						{network.allowed_hosts.join(", ") || "None"}
					</Description>
					<Description label="MCP servers">
						{network.allow_mcp_servers ? "Allowed" : "Blocked"}
					</Description>
					<Description label="Package managers">
						{network.allow_package_managers ? "Allowed" : "Blocked"}
					</Description>
				</>
			) : null}
		</>
	)
}

function SetupDetails({
	setup,
}: {
	readonly setup: EnvironmentSetup | undefined
}): React.JSX.Element {
	const packages = MANAGERS.flatMap(({ key }) =>
		(setup?.packages?.[key] ?? []).map((name) => `${key} ${name}`),
	)
	return (
		<>
			<Description label="Packages">
				{packages.length === 0 ? "None" : packages.join(", ")}
			</Description>
			<Description label="Setup script">
				{setup?.script === undefined ? (
					"None"
				) : (
					<pre className="font-mono text-control whitespace-pre-wrap">{setup.script}</pre>
				)}
			</Description>
		</>
	)
}

function EnvironmentReview({
	current,
	hasNewVersion,
	conflictingHosts,
	setupConflicts,
	saving,
	onReview,
}: {
	readonly current: JsonEnvironment
	readonly hasNewVersion: boolean
	readonly conflictingHosts: boolean
	readonly setupConflicts: ReadonlyArray<SetupConflict>
	readonly saving: boolean
	readonly onReview: (keepDraftHosts: boolean, keepSavedSetup: ReadonlyArray<SetupField>) => void
}): React.JSX.Element {
	const [hosts, setHosts] = useState<SetupChoice>()
	const [setup, setSetup] = useState<Partial<Record<SetupField, SetupChoice>>>({})
	const hasSetupConflicts = setupConflicts.length > 0
	const reviewHosts = (choice: SetupChoice) => {
		if (hasSetupConflicts) {
			setHosts(choice)
		} else {
			onReview(choice === "draft", [])
		}
	}
	const client = useQueryClient()
	const refresh = useAction(() =>
		client.invalidateQueries({ queryKey: environmentQuery(current.id).queryKey }),
	)
	return (
		<Callout>
			<p>Your draft is still here. Review the current environment before saving.</p>
			{hasNewVersion ? (
				<div className="mt-3 space-y-3">
					<DescriptionList>
						<Description label="Name">{current.name}</Description>
						<Description label="Description">{current.description || "None"}</Description>
						<NetworkDetails network={current.config.networking} />
						{!hasSetupConflicts && current.config.setup !== undefined ? (
							<SetupDetails setup={current.config.setup} />
						) : null}
					</DescriptionList>
					{conflictingHosts ? (
						<>
							<p>The saved and draft allowlists both changed. Choose the list to keep.</p>
							<div className="flex flex-wrap gap-2">
								<Button
									type="button"
									size="sm"
									variant={hasSetupConflicts && hosts === "saved" ? "default" : "outline"}
									disabled={saving}
									aria-pressed={hasSetupConflicts ? hosts === "saved" : undefined}
									onClick={() => reviewHosts("saved")}
								>
									Keep saved allowlist
								</Button>
								<Button
									type="button"
									size="sm"
									variant={hasSetupConflicts && hosts === "draft" ? "default" : "outline"}
									disabled={saving}
									aria-pressed={hasSetupConflicts ? hosts === "draft" : undefined}
									onClick={() => reviewHosts("draft")}
								>
									Keep draft allowlist
								</Button>
							</div>
						</>
					) : null}
					{setupConflicts.map(({ key, label, saved, draft }) => (
						<section key={key} aria-label={label} className="space-y-2 border-t pt-3">
							<h3 className="font-medium">{label}</h3>
							<div className="grid gap-2 sm:grid-cols-2">
								{(
									[
										["saved", saved],
										["draft", draft],
									] as const
								).map(([choice, value]) => (
									<div key={choice} className="min-w-0 space-y-1">
										<pre className="max-h-40 overflow-auto font-mono whitespace-pre-wrap">
											{value === "" ? "None" : value}
										</pre>
										<Button
											size="sm"
											variant={setup[key] === choice ? "default" : "outline"}
											disabled={saving}
											aria-pressed={setup[key] === choice}
											onClick={() => setSetup((previous) => ({ ...previous, [key]: choice }))}
										>
											Keep {choice} {label.toLowerCase()}
										</Button>
									</div>
								))}
							</div>
						</section>
					))}
					{!conflictingHosts || hasSetupConflicts ? (
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={
								saving ||
								(conflictingHosts && hosts === undefined) ||
								setupConflicts.some(({ key }) => setup[key] === undefined)
							}
							onClick={() =>
								onReview(
									hosts !== "saved",
									setupConflicts.filter(({ key }) => setup[key] === "saved").map(({ key }) => key),
								)
							}
						>
							Use v{current.version} as the base
						</Button>
					) : null}
				</div>
			) : (
				<Button
					type="button"
					size="sm"
					variant="outline"
					className="mt-3"
					disabled={refresh.pending || saving}
					onClick={() => refresh.run()}
				>
					Check latest version
				</Button>
			)}
		</Callout>
	)
}

const changesOf = (base: JsonEnvironment, draft: EnvironmentDraft): UpdateEnvironmentBody => {
	const name = draft.name === base.name ? base.name : draft.name.trim()
	const description =
		draft.description === (base.description ?? "")
			? base.description
			: draft.description === ""
				? null
				: draft.description
	const previous = base.config.networking
	const policy = networkInput(draft.network)
	const setup = setupInput(draft.setup)
	const setupChanged = !sameSetup(setup, setupInput(setupDraft(base.config.setup)))
	const policyChanged =
		policy.type !== previous.type ||
		(policy.type === "limited" &&
			previous.type === "limited" &&
			(policy.allow_mcp_servers !== previous.allow_mcp_servers ||
				policy.allow_package_managers !== previous.allow_package_managers ||
				!sameHosts(policy.allowed_hosts, previous.allowed_hosts)))
	return {
		version: base.version,
		...(name === base.name ? {} : { name }),
		...(description === base.description ? {} : { description }),
		...(policyChanged || setupChanged ? { config: configInput(policy, setup) } : {}),
	}
}

function EnvironmentEditor({
	current,
	onClose,
}: {
	readonly current: JsonEnvironment
	readonly onClose: () => void
}): React.JSX.Element {
	const [base, setBase] = useState(current)
	const [draft, setDraft] = useState(() => draftOf(current))
	const [conflictVersion, setConflictVersion] = useState<number>()
	const conflict = conflictVersion === base.version
	const updated = base.version !== current.version
	const archived = current.archived_at !== null
	const save = useAction(
		async (body: UpdateEnvironmentBody) => {
			try {
				return await checkfu.environments.update(base.id, body)
			} catch (error) {
				if (error instanceof ApiError && error.status === 409) {
					setConflictVersion(body.version)
				} else {
					setConflictVersion(undefined)
				}
				throw error
			}
		},
		{ invalidates, then: onClose },
	)
	const changes = changesOf(base, draft)
	const changed = Object.keys(changes).length > 1
	const review = !archived && (updated || conflict)
	const baseDraft = draftOf(base)
	const currentDraft = draftOf(current)
	const setupConflicts = updated
		? setupConflictsOf(draft.setup, baseDraft.setup, currentDraft.setup)
		: []
	const draftHosts = hostValues(draft.network.hosts)
	const baseHosts = hostValues(baseDraft.network.hosts)
	const savedHosts = hostValues(currentDraft.network.hosts)
	const conflictingHosts =
		updated &&
		draft.network.type === "limited" &&
		currentDraft.network.type === "limited" &&
		!sameHosts(draftHosts, baseHosts) &&
		!sameHosts(savedHosts, baseHosts) &&
		!sameHosts(draftHosts, savedHosts)
	const canSave = !archived && !review && changed && changes.name !== "" && !save.blocked
	return (
		<form
			className="max-w-2xl space-y-4"
			onSubmit={(event) => {
				event.preventDefault()
				if (canSave) {
					save.run(changes)
				}
			}}
		>
			<ActionReceipt receipt={save.receipt} onVisible={save.confirmReceipt} />
			{archived ? <Callout>This environment was archived while you were editing.</Callout> : null}
			{review ? (
				<EnvironmentReview
					key={current.version}
					current={current}
					hasNewVersion={updated}
					conflictingHosts={conflictingHosts}
					setupConflicts={setupConflicts}
					saving={save.blocked}
					onReview={(keepDraftHosts, keepSavedSetup) => {
						const rebased = rebaseDraft(draft, baseDraft, currentDraft, keepSavedSetup)
						setDraft(
							keepDraftHosts
								? rebased
								: {
										...rebased,
										network: { ...rebased.network, hosts: currentDraft.network.hosts },
									},
						)
						setBase(current)
					}}
				/>
			) : null}
			<fieldset
				disabled={archived || save.blocked || setupConflicts.length > 0}
				className="min-w-0 space-y-4"
			>
				<EnvironmentFields draft={draft} onChange={setDraft} />
			</fieldset>
			<p className="text-control text-muted-foreground">
				Sessions pick up network changes when their next turn starts.
			</p>
			{save.error === undefined || conflictVersion !== undefined || updated ? null : (
				<Callout tone="error">{save.error}</Callout>
			)}
			<div className="flex flex-wrap gap-2">
				<Button type="submit" disabled={!canSave}>
					Save changes
				</Button>
				<Button type="button" variant="outline" disabled={save.blocked} onClick={onClose}>
					Cancel
				</Button>
			</div>
		</form>
	)
}
