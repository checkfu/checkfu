import { ModelCredentialField } from "../provider-credentials.tsx"
import { harnessLabels } from "../harness-labels.ts"
import { AGENT_HARNESSES, isAgentHarness, normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { Input, Select, Textarea } from "@checkfu/ui/input"
import { Description, DescriptionList, PageHeader } from "@checkfu/ui/page-header"
import { DataTable } from "@checkfu/ui/table"
import type { CreateAgentBody } from "@checkfu/sdk/Api"
import type { JsonAgent } from "@checkfu/sdk/client"
import { useSuspenseQuery } from "@tanstack/react-query"
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router"
import { DownloadIcon, PlusIcon } from "lucide-react"
import { lazy, Suspense, useState } from "react"
import type * as React from "react"
import { Pager } from "../pager.tsx"
import { checkfu, deploymentApiUrl } from "../api.ts"
import { agentQuery, agentsPage, present } from "../queries.ts"
import { LifecycleStatus } from "../status.tsx"
import { ActionReceipt } from "../action-receipt.tsx"
import { ModelField } from "../model-field.tsx"
import { useAction, useSubmissionKey } from "../use-action.ts"
import {
	bodyOf,
	changesFrom,
	changesFromSource,
	draftOf,
	editSourceBody,
	emptyDraft,
	hasProblems,
	problemsOf,
	rebase,
} from "../agent-draft.ts"
import type { AgentDraft } from "../agent-draft.ts"
import { AgentToolsFields, AgentToolsSummary } from "./agent-tools.tsx"

import { loadAgentSource, readAgentSource } from "../agent-source.ts"
import type { AgentSourceCodec, AgentSourceReading } from "../agent-source.ts"
import { AgentConfigurationView, AgentModeControl, AgentSourceFields } from "../agent-yaml.tsx"

const list = getRouteApi("/_app/agents/")
const detail = getRouteApi("/_app/agents/$agentId")

const AgentIntegration = lazy(async () => ({
	default: (await import("./agent-integration.tsx")).AgentIntegration,
}))

export function AgentsPage(): React.JSX.Element {
	const search = list.useSearch()
	const page = useSuspenseQuery(agentsPage(search.page)).data
	return (
		<>
			<PageHeader
				title="Agents"
				description="Configure a harness, model, and instructions. Changes create a new agent version."
				actions={
					<Button size="sm" asChild>
						<Link to="/agents/new">
							<PlusIcon /> New agent
						</Link>
					</Button>
				}
			/>
			<DataTable
				rows={page.data}
				rowKey={(agent) => agent.id}
				empty="No agents yet."
				columns={[
					{
						key: "name",
						header: "Name",
						cell: (agent) => (
							<Link
								to="/agents/$agentId"
								params={{ agentId: agent.id }}
								className="hover:underline"
							>
								{agent.name}
							</Link>
						),
					},
					{
						key: "id",
						header: "ID",
						cell: (agent) => shortId(agent.id),
						className: "font-mono text-xs text-muted-foreground",
					},
					{
						key: "model",
						header: "Model",
						cell: (agent) => agent.model.id,
						className: "font-mono text-xs",
					},
					{
						key: "version",
						header: "Version",
						cell: (agent) => `v${agent.version}`,
						className: "text-muted-foreground",
					},
					{
						key: "status",
						header: "Status",
						cell: (agent) => <LifecycleStatus resource={agent} />,
					},
					{
						key: "updated",
						header: "Updated",
						cell: (agent) => timeAgo(agent.updated_at),
						className: "text-muted-foreground",
					},
				]}
			/>
			<Pager next={page.next_page} paged={search.page !== undefined} />
		</>
	)
}

type AgentSubmission =
	| { readonly kind: "form"; readonly draft: AgentDraft }
	| { readonly kind: "yaml"; readonly body: CreateAgentBody }

interface SourceEdit {
	readonly codec: AgentSourceCodec
	readonly text: string
	readonly reading: AgentSourceReading
	readonly touched: boolean
}

function AgentForm<Saved>({
	draft,
	onChange,
	sourceBody,
	submitLabel,
	notice,
	onSubmit,
	onSaved,
	onCancel,
}: {
	readonly draft: AgentDraft
	readonly onChange: (draft: AgentDraft) => void
	readonly sourceBody?: (draft: AgentDraft) => CreateAgentBody
	readonly submitLabel: string
	readonly notice?: (canRebase: boolean) => React.ReactNode
	readonly onSubmit: (submission: AgentSubmission) => Promise<Saved>
	readonly onSaved: (saved: Saved) => void
	readonly onCancel?: () => void
}): React.JSX.Element {
	const action = useAction(onSubmit, { invalidates: [["agents"]], then: onSaved })
	const [showYaml, setShowYaml] = useState(false)
	const [source, setSource] = useState<SourceEdit>()
	const load = useAction(loadAgentSource, {
		then: (codec) => {
			const text = codec.agentDefinitionYaml(sourceBody?.(draft) ?? bodyOf(draft))
			setSource({ codec, text, reading: readAgentSource(codec, text), touched: false })
		},
	})
	const set =
		(field: "name" | "model" | "system" | "description") =>
		(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
			setSource(undefined)
			const text = event.target.value
			const value = text === "" && (field === "system" || field === "description") ? null : text
			onChange({ ...draft, [field]: value })
		}
	const invalidSource = source?.touched === true && source.reading.body === undefined
	const problems = problemsOf(draft)
	const unavailableHarness = draft.harness === ""
	const invalidForm =
		problems.customTools.size > 0 || (!showYaml && (unavailableHarness || hasProblems(problems)))
	const editNotice = notice?.(!invalidSource)
	const changeSource = (text: string) => {
		if (source === undefined) {
			return
		}
		const reading = readAgentSource(source.codec, text)
		setSource({ ...source, text, reading, touched: true })
		if (reading.body !== undefined) {
			onChange(draftOf(reading.body))
		}
	}
	return (
		<form
			className="max-w-2xl"
			onSubmit={(event) => {
				event.preventDefault()
				if (editNotice !== undefined || invalidSource || invalidForm) {
					return
				}
				if (!showYaml && source?.touched !== true) {
					action.run({ kind: "form", draft })
				} else if (source?.reading.body !== undefined) {
					action.run({ kind: "yaml", body: source.reading.body })
				}
			}}
		>
			<ActionReceipt receipt={action.receipt} href={(id) => `/agents/${encodeURIComponent(id)}`} />
			<fieldset disabled={action.blocked} className="min-w-0 space-y-4">
				<AgentModeControl
					formLabel="Form"
					disabled={load.pending || unavailableHarness}
					disableForm={invalidSource}
					showYaml={showYaml}
					setShowYaml={(show) => {
						setShowYaml(show)
						if (show && source === undefined && !load.pending) {
							load.run()
						}
					}}
				/>
				{showYaml ? (
					source === undefined ? (
						load.error === undefined ? (
							<p role="status" className="text-sm text-muted-foreground">
								Loading YAML…
							</p>
						) : (
							<Callout tone="error">{load.error}</Callout>
						)
					) : (
						<AgentSourceFields
							text={source.text}
							reading={source.reading}
							touched={source.touched}
							onChange={changeSource}
						/>
					)
				) : (
					<div className="min-w-0 space-y-4">
						<Field label="Name">
							<Input required value={draft.name} onChange={set("name")} />
						</Field>
						<Field label="Harness">
							<Select
								value={draft.harness}
								onChange={(event) => {
									const harness = event.target.value
									if (isAgentHarness(harness)) {
										setSource(undefined)
										onChange({
											...draft,
											harness,
											...(harness === "pi" ||
											draft.modelCredential === null ||
											draft.modelCredential === undefined
												? {}
												: { modelCredential: null }),
										})
									}
								}}
							>
								{unavailableHarness && (
									<option value="" disabled>
										Choose an available harness
									</option>
								)}
								{AGENT_HARNESSES.map((harness) => (
									<option key={harness} value={harness}>
										{harnessLabels[harness]}
									</option>
								))}
							</Select>
						</Field>
						{draft.harness === "custom" ? (
							<Field
								label="Model"
								description="Enter a model ID accepted by the deployment’s custom harness."
							>
								<Input required value={draft.model} onChange={set("model")} />
							</Field>
						) : (
							<ModelField
								value={draft.model}
								harness={draft.harness === "" ? undefined : draft.harness}
								onChange={set("model")}
							/>
						)}
						{draft.harness === "pi" ? (
							<ModelCredentialField
								value={draft.modelCredential ?? null}
								onChange={(modelCredential) => {
									setSource(undefined)
									onChange({ ...draft, modelCredential })
								}}
							/>
						) : null}
						<Field label="System prompt">
							<Textarea rows={8} value={draft.system ?? ""} onChange={set("system")} />
						</Field>
						<Field label="Description">
							<Input value={draft.description ?? ""} onChange={set("description")} />
						</Field>
						<AgentToolsFields
							draft={draft}
							problems={problems}
							onChange={(next) => {
								setSource(undefined)
								onChange(next)
							}}
						/>
					</div>
				)}
				{action.receipt !== undefined || action.error === undefined ? null : (
					<Callout tone="error">{action.error}</Callout>
				)}
				{editNotice}
				<div className="flex gap-2">
					<Button
						type="submit"
						disabled={
							action.blocked ||
							editNotice !== undefined ||
							invalidSource ||
							invalidForm ||
							(showYaml && source?.reading.body === undefined)
						}
					>
						{submitLabel}
					</Button>
					{onCancel === undefined ? null : (
						<Button variant="ghost" onClick={onCancel}>
							Cancel
						</Button>
					)}
				</div>
			</fieldset>
		</form>
	)
}

export function NewAgentPage(): React.JSX.Element {
	const navigate = useNavigate()
	const createKey = useSubmissionKey()
	const [draft, setDraft] = useState(emptyDraft)
	return (
		<>
			<PageHeader title="New agent" breadcrumb={<Link to="/agents">Agents</Link>} />
			<AgentForm
				draft={draft}
				onChange={setDraft}
				sourceBody={bodyOf}
				submitLabel="Create agent"
				onSubmit={async (submission) => {
					const body = normalizeAgentCreateBody(
						submission.kind === "form" ? bodyOf(submission.draft) : submission.body,
					)
					const agent = await checkfu.agents.create(body, createKey.keyFor(body))
					createKey.settle()
					return agent
				}}
				onSaved={(agent) =>
					void navigate({ to: "/agents/$agentId", params: { agentId: agent.id } })
				}
			/>
		</>
	)
}

export function AgentPage(): React.JSX.Element {
	const { agentId } = detail.useParams()
	const { version } = detail.useSearch()
	const agent = present(useSuspenseQuery(agentQuery(agentId, version)))
	return version === undefined ? (
		<AgentView key={agent.id} agent={agent} />
	) : (
		<AgentRevisionView key={`${agent.id}:${version}`} agent={agent} />
	)
}

function AgentRevisionView({ agent }: { readonly agent: JsonAgent }): React.JSX.Element {
	return (
		<>
			<PageHeader
				title={agent.name}
				id={agent.id}
				breadcrumb={<Link to="/agents">Agents</Link>}
				accessory={<span className="text-xs text-muted-foreground">Read-only revision</span>}
				description={agent.description ?? undefined}
				actions={
					<>
						{agent.archived_at === null ? <StartAgentSession agent={agent} /> : null}
						<Button variant="outline" size="sm" asChild>
							<Link to="/agents/$agentId" params={{ agentId: agent.id }} search={{}}>
								View current agent
							</Link>
						</Button>
					</>
				}
			/>
			<AgentConfiguration agent={agent} />
		</>
	)
}

function StartAgentSession({ agent }: { readonly agent: Pick<JsonAgent, "id" | "version"> }) {
	return (
		<Button size="sm" asChild>
			<Link to="/sessions/new" search={{ agent: agent.id, agent_version: agent.version }}>
				Start session
			</Link>
		</Button>
	)
}

function AgentConfiguration({ agent }: { readonly agent: JsonAgent }): React.JSX.Element {
	const { harness, ...definition } = agent
	const details = (
		<>
			<DescriptionList>
				<Description label="Harness">
					{isAgentHarness(agent.harness) ? harnessLabels[agent.harness] : agent.harness}
				</Description>
				<Description label="Model">
					<span className="font-mono">{agent.model.id}</span>
				</Description>
				<Description label="Version">
					v{agent.version}
					{agent.version > 1 ? (
						<Link
							className="ml-2 underline"
							to="/agents/$agentId"
							params={{ agentId: agent.id }}
							search={{ version: agent.version - 1 }}
							preload={false}
						>
							View revision {agent.version - 1}
						</Link>
					) : null}
				</Description>
				<Description label="Created">{timeAgo(agent.created_at)}</Description>
				<Description label="Updated">{timeAgo(agent.updated_at)}</Description>
			</DescriptionList>
			<section className="space-y-2">
				<h2 className="text-sm font-medium">System prompt</h2>
				<pre className="rounded-lg border bg-muted/40 p-4 text-control whitespace-pre-wrap">
					{agent.system ?? "None"}
				</pre>
			</section>
			<AgentToolsSummary agent={agent} />
		</>
	)
	return isAgentHarness(harness) ? (
		<AgentConfigurationView agent={{ ...definition, harness }}>{details}</AgentConfigurationView>
	) : (
		details
	)
}

interface Edit {
	readonly base: JsonAgent
	readonly draft: AgentDraft
}

const editNotice = (
	agent: JsonAgent,
	edit: Edit,
	apply: (draft: AgentDraft) => void,
	canRebase: boolean,
): React.ReactNode => {
	if (agent.archived_at !== null) {
		return (
			<Callout>
				This agent was archived while you were editing, so it can no longer be updated. Your draft
				is still here to copy.
			</Callout>
		)
	}
	if (agent.version <= edit.base.version) {
		return undefined
	}
	const { draft, overlapping, orphaned, conflictingToolNames } = rebase(
		edit.base,
		edit.draft,
		agent,
	)
	const invalidTools = problemsOf(edit.draft).customTools.size > 0
	return (
		<Callout tone={orphaned.length === 0 ? "info" : "error"}>
			<p>
				This agent was saved as v{agent.version} while you were editing v{edit.base.version}.
				{canRebase && invalidTools
					? " Fix the custom tool settings before applying your edits to the newer version."
					: canRebase
						? overlapping.length === 0
							? " Your changes can be applied to the newer version."
							: ` Applying your edits will replace the newer ${overlapping.join(", ")}.`
						: " Fix the YAML errors before applying your edits to the newer version."}
			</p>
			{orphaned.map((name) => (
				<p key={name}>
					You edited MCP server {name}, which v{agent.version} renamed or removed. Applying your
					edits adds your version of {name} back to the draft.
				</p>
			))}
			{conflictingToolNames.length === 0 || invalidTools ? null : (
				<p>
					Both edits use {conflictingToolNames.join(", ")}. Applying your edits keeps both
					definitions. Give each custom tool a unique name before saving.
				</p>
			)}
			<Button
				size="sm"
				variant="outline"
				className="mt-2"
				disabled={!canRebase || invalidTools}
				onClick={() => apply(draft)}
			>
				Apply my edits to v{agent.version}
			</Button>
		</Callout>
	)
}

const exportSavedAgent = async (agent: JsonAgent): Promise<void> => {
	const [{ downloadAgentProject }, baseUrl] = await Promise.all([
		import("../agent-export.ts"),
		deploymentApiUrl(),
	])
	await downloadAgentProject(agent, baseUrl)
}

function AgentView({ agent }: { readonly agent: JsonAgent }): React.JSX.Element {
	const [edit, setEdit] = useState<Edit | null>(null)
	const [integration, setIntegration] = useState(false)
	const archive = useAction(checkfu.agents.archive, { invalidates: [["agents"]] })
	const exportProject = useAction(exportSavedAgent)
	const archived = agent.archived_at !== null
	return (
		<>
			<ActionReceipt receipt={archive.receipt} onVisible={archive.confirmReceipt} />
			<PageHeader
				title={agent.name}
				id={agent.id}
				breadcrumb={<Link to="/agents">Agents</Link>}
				accessory={<LifecycleStatus resource={agent} />}
				description={agent.description ?? undefined}
				actions={
					archived || edit !== null ? undefined : (
						<>
							<StartAgentSession agent={agent} />
							<Button
								variant="outline"
								size="sm"
								aria-expanded={integration}
								onClick={() => setIntegration((shown) => !shown)}
							>
								Use with code
							</Button>
							<Button
								variant="outline"
								size="sm"
								disabled={exportProject.pending || !isAgentHarness(agent.harness)}
								onClick={() => exportProject.run(agent)}
							>
								<DownloadIcon /> Export as code
							</Button>
							<Button
								variant="outline"
								size="sm"
								onClick={() => setEdit({ base: agent, draft: draftOf(agent) })}
							>
								Edit
							</Button>
							<Button
								variant="destructive"
								size="sm"
								disabled={archive.blocked}
								onClick={() => archive.run(agent.id, agent.version)}
							>
								Archive
							</Button>
						</>
					)
				}
			/>
			{archive.receipt !== undefined || archive.error === undefined ? null : (
				<Callout tone="error">{archive.error}</Callout>
			)}
			{exportProject.error === undefined ? null : (
				<Callout tone="error">{exportProject.error}</Callout>
			)}
			{integration && edit === null && !archived ? (
				<div className="mb-6">
					<Suspense fallback={<p role="status">Loading examples…</p>}>
						<AgentIntegration agent={agent} />
					</Suspense>
				</div>
			) : null}
			{edit === null ? (
				<AgentConfiguration agent={agent} />
			) : (
				<AgentForm
					key={edit.base.version}
					draft={edit.draft}
					sourceBody={editSourceBody}
					onChange={(draft) => setEdit({ ...edit, draft })}
					submitLabel="Save new version"
					notice={(canRebase) =>
						editNotice(agent, edit, (draft) => setEdit({ base: agent, draft }), canRebase)
					}
					onCancel={() => setEdit(null)}
					onSubmit={async (submission) => {
						const changes =
							submission.kind === "form"
								? changesFrom(edit.base, submission.draft)
								: changesFromSource(edit.base, submission.body)
						if (Object.keys(changes).length > 0) {
							await checkfu.agents.update(edit.base.id, {
								version: edit.base.version,
								...changes,
							})
						}
					}}
					onSaved={() => setEdit(null)}
				/>
			)}
		</>
	)
}
