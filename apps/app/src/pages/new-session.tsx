import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Textarea } from "@checkfu/ui/input"
import { PageHeader } from "@checkfu/ui/page-header"
import { useInfiniteQuery, useQueryClient, useSuspenseInfiniteQuery } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import { lazy, Suspense, useState } from "react"
import type * as React from "react"
import { ApiError, checkfu, errorMessage } from "../api.ts"
import { choicesOf, OptionPicker } from "../option-picker.tsx"
import { agentChoices, environmentChoices, fileQuery, vaultChoices } from "../queries.ts"
import { selection } from "../selection.ts"
import {
	checkoutError,
	fileMountError,
	namesResource,
	resourceBody,
	resourceIdentity,
} from "../session-resources.ts"
import { ActionReceipt } from "../action-receipt.tsx"
import { useAction, useSubmissionKey } from "../use-action.ts"

import {
	bindingsOf,
	hasFailedLookup,
	hasGoneSelection,
	placeError,
	SessionCredentialFields,
	useSessionChoices,
} from "./session-bindings.tsx"
import type { ExplicitCredentials } from "./session-bindings.tsx"

import { artifactMountErrors, useMountChecks } from "./resource-checks.ts"
import type { ResourceDraftRow } from "./resource-checks.ts"
import { ResourcesEditor } from "./resource-editor.tsx"

const SessionSetup = lazy(async () => ({
	default: (await import("../session-setup.tsx")).SessionSetup,
}))

const FileUpload = lazy(async () => ({ default: (await import("../file-upload.tsx")).FileUpload }))

const NO_VAULTS: ReadonlyArray<string> = []
const NO_CREDENTIALS: ExplicitCredentials = {}

export function NewSessionPage({
	fileId,
}: {
	readonly fileId?: string | undefined
}): React.JSX.Element {
	const navigate = useNavigate()
	const queryClient = useQueryClient()
	const agentOptions = choicesOf(useSuspenseInfiniteQuery(agentChoices))
	const environmentOptions = choicesOf(useSuspenseInfiniteQuery(environmentChoices))
	const agents = agentOptions.items
	const environments = environmentOptions.items
	const [task, setTask] = useState("")
	const [chosenAgent, setAgentId] = useState(() => agents[0]?.id)
	const [chosenEnvironment, setEnvironmentId] = useState(() => environments[0]?.id)
	const agent = selection(agents, chosenAgent)
	const environment = selection(environments, chosenEnvironment)
	const agentId = agent.id
	const environmentId = environment.id
	const [title, setTitle] = useState("")
	const [uploadBlocked, setUploadBlocked] = useState(false)
	const [otherDrafts, setOtherDrafts] = useState<ReadonlyArray<ResourceDraftRow>>([])
	const [filePath, setFilePath] = useState<{ readonly fileId: string; readonly value: string }>()
	const resources: ReadonlyArray<ResourceDraftRow> =
		fileId === undefined
			? otherDrafts
			: [
					...otherDrafts,
					{
						type: "file",
						key: fileId,
						fileId,
						mountPath: filePath?.fileId === fileId ? filePath.value : "",
					},
				]
	const setResources = (drafts: ReadonlyArray<ResourceDraftRow>) => {
		setOtherDrafts(drafts.filter((draft) => draft.type !== "file" || draft.fileId !== fileId))
		const file = drafts.find((draft) => draft.type === "file" && draft.fileId === fileId)
		if (file?.type === "file") {
			setFilePath({ fileId: file.fileId, value: file.mountPath })
		} else if (fileId !== undefined) {
			setFilePath(undefined)
			void navigate({ to: "/sessions/new", search: {}, replace: true })
		}
	}
	const mountChecks = useMountChecks(resources)
	const mountErrors = artifactMountErrors(resources)
	const ready =
		agentId !== "" &&
		environmentId !== "" &&
		mountErrors.size === 0 &&
		resources.every(
			(resource) =>
				namesResource(resource) &&
				checkoutError(resource) === undefined &&
				fileMountError(resource) === undefined &&
				(resource.type === "github_repository" ||
					mountChecks.get(resource.key)?.state === "active"),
		)
	const [picked, setPicked] = useState<{
		readonly agentId: string
		readonly vaultIds: ReadonlyArray<string>
		readonly explicit: ExplicitCredentials
	}>({ agentId: "", vaultIds: NO_VAULTS, explicit: NO_CREDENTIALS })
	const mine = picked.agentId === agentId ? picked : undefined
	const vaultIds = mine?.vaultIds ?? NO_VAULTS
	const explicit = mine?.explicit ?? NO_CREDENTIALS
	const setVaultIds = (ids: ReadonlyArray<string>) =>
		setPicked({ agentId, vaultIds: ids, explicit })
	const setExplicit = (next: ExplicitCredentials) =>
		setPicked({ agentId, vaultIds, explicit: next })
	const shown = agents.find((option) => option.id === agentId)
	const servers = shown?.mcp_servers ?? []
	const usesVaults = servers.length > 0
	const vaultQuery = useInfiniteQuery({ ...vaultChoices, enabled: usesVaults })
	const vaultList = {
		items: usesVaults ? (vaultQuery.data?.pages.flatMap((page) => page.data) ?? []) : [],
		more: usesVaults && vaultQuery.hasNextPage ? () => void vaultQuery.fetchNextPage() : null,
		loading: usesVaults && vaultQuery.isPending,
		error:
			!usesVaults || vaultQuery.error === null || vaultQuery.isFetchNextPageError
				? undefined
				: errorMessage(vaultQuery.error),
		moreError:
			usesVaults && vaultQuery.isFetchNextPageError && vaultQuery.error !== null
				? errorMessage(vaultQuery.error)
				: undefined,
		retry: () => void vaultQuery.refetch(),
	}
	const chosenVaults = usesVaults ? vaultIds : NO_VAULTS
	const chosenCredentials = usesVaults ? explicit : NO_CREDENTIALS
	const choices = useSessionChoices(servers, vaultList.items, chosenVaults, chosenCredentials)
	const blocked = hasGoneSelection(choices.gone)
	const unchecked = hasFailedLookup(choices.failed)
	const canStart = ready && !blocked && !unchecked && !choices.checking && !uploadBlocked
	const startKey = useSubmissionKey()
	const start = useAction(
		async () => {
			if (!canStart) {
				return undefined
			}
			const body = {
				agent:
					shown === undefined
						? agentId
						: { type: "agent" as const, id: shown.id, version: shown.version },
				environment_id: environmentId,
				title: title.trim() === "" ? null : title.trim(),
				...(task.trim() === ""
					? {}
					: {
							initial_events: [
								{ type: "user.message" as const, content: [{ type: "text" as const, text: task }] },
							],
						}),
				...(resources.length === 0 ? {} : { resources: resources.map(resourceBody) }),
				...bindingsOf(servers, chosenVaults, chosenCredentials, choices.credentials),
			}
			const identity = {
				...body,
				...(resources.length === 0 ? {} : { resources: resources.map(resourceIdentity) }),
			}
			try {
				const session = await checkfu.sessions.create(body, startKey.keyFor(identity))
				startKey.settle()
				return session
			} catch (error) {
				if (error instanceof ApiError && error.status === 404) {
					for (const resource of resources) {
						if (resource.type === "file") {
							void queryClient.invalidateQueries({
								queryKey: fileQuery(resource.fileId).queryKey,
								exact: true,
							})
						}
					}
				}
				throw error
			}
		},
		{
			invalidates: [["sessions"]],
			then: (session) => {
				if (session !== undefined) {
					void navigate({ to: "/sessions/$sessionId", params: { sessionId: session.id } })
				}
			},
		},
	)
	const startError = placeError(
		start.receipt === undefined ? start.error : undefined,
		start.errorCode,
		servers,
	)
	return (
		<>
			<ActionReceipt receipt={start.receipt} href={(id) => `/sessions/${encodeURIComponent(id)}`} />
			<PageHeader title="New session" breadcrumb={<Link to="/sessions">Sessions</Link>} />
			<div className="mb-4 max-w-2xl">
				<Field
					label="Task"
					description="Optional. The first message sent when this session starts."
				>
					<Textarea
						rows={4}
						disabled={start.blocked}
						placeholder="Describe what you want the agent to do"
						value={task}
						onChange={(event) => setTask(event.target.value)}
					/>
				</Field>
			</div>
			{(agents.length === 0 && agentOptions.more === null) ||
			(environments.length === 0 && environmentOptions.more === null) ? (
				<Suspense fallback={<p role="status">Loading session setup…</p>}>
					<SessionSetup
						agent={agents.length === 0 && agentOptions.more === null}
						environment={environments.length === 0 && environmentOptions.more === null}
					/>
				</Suspense>
			) : (
				<form
					className="max-w-2xl"
					onSubmit={(event) => {
						event.preventDefault()
						if (canStart) {
							start.run()
						}
					}}
				>
					<fieldset disabled={start.blocked} className="min-w-0 space-y-4">
						<OptionPicker
							label="Agent"
							noun="agents"
							placeholder="Choose an agent"
							options={agentOptions}
							value={agent}
							onChange={setAgentId}
							describe={(agent) => `${agent.name} (${agent.model.id})`}
						/>
						<OptionPicker
							label="Environment"
							noun="environments"
							placeholder="Choose an environment"
							options={environmentOptions}
							value={environment}
							onChange={setEnvironmentId}
							describe={(environment) => environment.name}
						/>
						<Field label="Title">
							<Input value={title} onChange={(event) => setTitle(event.target.value)} />
						</Field>
						<ResourcesEditor
							drafts={resources}
							checks={mountChecks}
							mountErrors={mountErrors}
							onChange={setResources}
						/>
						<Suspense fallback={<p role="status">Loading file upload…</p>}>
							<FileUpload
								onBlockedChange={setUploadBlocked}
								onUploaded={(file) =>
									setOtherDrafts((drafts) => [
										...drafts,
										{
											type: "file",
											key: file.id,
											fileId: file.id,
											mountPath: file.filename,
										},
									])
								}
							/>
						</Suspense>
						<SessionCredentialFields
							agent={agents.find((option) => option.id === agentId)}
							vaultList={vaultList}
							vaultIds={chosenVaults}
							onVaults={setVaultIds}
							explicit={chosenCredentials}
							onExplicit={setExplicit}
							error={startError}
						/>
						{startError.server !== undefined || startError.message === undefined ? null : (
							<Callout tone="error">{startError.message}</Callout>
						)}
						{blocked ? (
							<Callout tone="error">
								A vault or credential chosen above is no longer available. Remove or replace it to
								start the session.
							</Callout>
						) : null}
						{unchecked ? (
							<Callout tone="error">
								A vault or credential chosen above could not be checked. Retry it, or remove it, to
								start the session.
							</Callout>
						) : null}
						{choices.checking ? (
							<p className="text-control text-muted-foreground">Checking your choices…</p>
						) : null}
						<Button type="submit" disabled={start.blocked || !canStart}>
							Start session
						</Button>
					</fieldset>
				</form>
			)}
		</>
	)
}
