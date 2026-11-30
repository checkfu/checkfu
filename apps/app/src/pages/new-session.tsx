import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { font, space } from "@checkfu/ui/tokens.stylex"
import {
	NO_MACHINE_CREDENTIALS,
	hasMachineProblem,
	machineCredentialsInVaults,
	machineCredentialsOf,
	goneMachine,
} from "./session-machine-choices.ts"
import type { MachineChoices } from "./session-machine-choices.ts"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import type { JsonAgent, JsonEnvironment } from "@checkfu/sdk/client"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input, Textarea } from "@checkfu/ui/input"
import { PageHeader } from "@checkfu/ui/page-header"
import { useQuery, useQueryClient, useSuspenseInfiniteQuery } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import { lazy, Suspense, useState } from "react"
import type * as React from "react"
import { ApiError, checkfu } from "../api.ts"
import { choicesOf, OptionPicker } from "../option-picker.tsx"
import { agentChoices, agentQuery, environmentChoices, fileQuery } from "../queries.ts"
import type { Choices } from "../option-picker.tsx"
import { selection } from "../selection.ts"
import { useVaultList } from "../vault-list.ts"
import {
	checkoutError,
	namesResource,
	resourceBody,
	resourceIdentity,
} from "../session-resources.ts"
import type { CreateSessionRequest } from "../session-resources.ts"
import { ActionReceipt } from "../action-receipt.tsx"
import { useAction, useSubmissionKey } from "../use-action.ts"

import {
	bindingsOf,
	credentialServers,
	hasFailedLookup,
	hasGoneSelection,
	placeError,
	useSessionChoices,
} from "./session-credential-choices.ts"
import type { ExplicitCredentials } from "./session-credential-choices.ts"

import { resourceMountErrors, useMountChecks } from "./resource-checks.ts"
import type { ResourceDraftRow } from "./resource-checks.ts"

const styles = stylex.create({
	body: {
		marginBottom: space.xl,
		maxWidth: "42rem",
	},
	form: {
		maxWidth: "42rem",
	},
	fields: {
		minWidth: "0",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: space.md,
		fontSize: font.control,
	},
})

const MachineCredentialFields = lazy(async () => ({
	default: (await import("./machine-credentials.tsx")).MachineCredentialFields,
}))

const ResourcesEditor = lazy(async () => ({
	default: (await import("./resource-editor.tsx")).ResourcesEditor,
}))

const SessionCredentialFields = lazy(async () => ({
	default: (await import("./session-bindings.tsx")).SessionCredentialFields,
}))

const SessionSetup = lazy(async () => ({
	default: (await import("../session-setup.tsx")).SessionSetup,
}))

const FileUpload = lazy(async () => ({ default: (await import("../file-upload.tsx")).FileUpload }))
const SavedFilePicker = lazy(() => import("./saved-file-picker.tsx"))

const NO_VAULTS: ReadonlyArray<string> = []
const NO_CREDENTIALS: ExplicitCredentials = {}

interface SessionSubmission {
	readonly intent: string
	readonly body: CreateSessionRequest
	readonly key: string
}

const createdChoiceKey = (kind: "agents" | "environments", id: string | undefined) =>
	[kind, "session-setup", id] as const

const useCreatedChoice = <
	T extends { readonly id: string; readonly version: number; readonly archived_at: string | null },
>(
	choices: Choices<T>,
	created: T | undefined,
	kind: "agents" | "environments",
	retrieve: (id: string, signal: AbortSignal) => Promise<T>,
): Choices<T> => {
	const [confirmed, setConfirmed] = useState<T>()
	const { data } = useQuery({
		queryKey: createdChoiceKey(kind, created?.id),
		enabled: created !== undefined,
		queryFn: async ({ signal }) => {
			if (created === undefined) {
				return null
			}
			try {
				return await retrieve(created.id, signal)
			} catch (error) {
				if (error instanceof ApiError && error.status === 404) {
					return null
				}
				throw error
			}
		},
	})
	if (created === undefined) {
		return choices
	}
	if (
		created.archived_at !== null ||
		data === null ||
		(data !== undefined && data.archived_at !== null)
	) {
		return { ...choices, items: choices.items.filter(({ id }) => id !== created.id) }
	}
	const listed = choices.items.find(({ id }) => id === created.id)
	let latest = confirmed?.id === created.id ? confirmed : created
	for (const candidate of [created, data, listed]) {
		if (candidate !== undefined && candidate.version > latest.version) {
			latest = candidate
		}
	}
	if (latest !== confirmed) {
		setConfirmed(latest)
	}
	if (listed === undefined) {
		return { ...choices, items: [...choices.items, latest] }
	}
	return listed.version >= latest.version
		? choices
		: { ...choices, items: choices.items.map((item) => (item === listed ? latest : item)) }
}

export function NewSessionPage({
	fileId,
	initialAgent,
}: {
	readonly fileId?: string | undefined
	readonly initialAgent?: JsonAgent
}): React.JSX.Element {
	const navigate = useNavigate()
	const queryClient = useQueryClient()
	const listedAgents = choicesOf(useSuspenseInfiniteQuery(agentChoices))
	const listedEnvironments = choicesOf(useSuspenseInfiniteQuery(environmentChoices))
	const [task, setTask] = useState("")
	const [chosenAgent, setAgentId] = useState(() => initialAgent?.id ?? listedAgents.items[0]?.id)
	const [chosenEnvironment, setEnvironmentId] = useState(() => listedEnvironments.items[0]?.id)
	const [creatingAgent, setCreatingAgent] = useState(false)
	const [creatingEnvironment, setCreatingEnvironment] = useState(false)
	const [createdAgent, setCreatedAgent] = useState<JsonAgent>()
	const [createdEnvironment, setCreatedEnvironment] = useState<JsonEnvironment>()
	const currentAgentOptions = useCreatedChoice(listedAgents, createdAgent, "agents", (id, signal) =>
		checkfu.agents.retrieve(id, { signal }),
	)
	const pinnedOwnerQuery = agentQuery(initialAgent?.id ?? "")
	const pinnedOwner = useQuery({ ...pinnedOwnerQuery, enabled: initialAgent !== undefined })
	const pinnedOwnerGone =
		(pinnedOwner.data !== undefined && pinnedOwner.data.archived_at !== null) ||
		(pinnedOwner.error instanceof ApiError && pinnedOwner.error.status === 404)
	const agentOptions =
		initialAgent === undefined
			? currentAgentOptions
			: {
					...currentAgentOptions,
					items: [
						...(pinnedOwnerGone ? [] : [initialAgent]),
						...currentAgentOptions.items.filter(({ id }) => id !== initialAgent.id),
					],
				}
	const environmentOptions = useCreatedChoice(
		listedEnvironments,
		createdEnvironment,
		"environments",
		checkfu.environments.retrieve,
	)
	const agents = agentOptions.items
	const environments = environmentOptions.items
	const firstAgent = agents[0]
	const firstEnvironment = environments[0]
	const selectAgent = (agent: JsonAgent) => {
		setCreatingAgent(false)
		setCreatedAgent(agent)
		setAgentId(agent.id)
	}
	const selectEnvironment = (environment: JsonEnvironment) => {
		setCreatingEnvironment(false)
		setCreatedEnvironment(environment)
		setEnvironmentId(environment.id)
	}
	const needsAgent = creatingAgent || (agents.length === 0 && agentOptions.more === null)
	const needsEnvironment =
		creatingEnvironment || (environments.length === 0 && environmentOptions.more === null)
	const agent = selection(agents, chosenAgent)
	const environment = selection(environments, chosenEnvironment)
	const agentId = agent.id
	const environmentId = environment.id
	const checkingPinnedOwner =
		agentId === initialAgent?.id && (!pinnedOwner.isSuccess || pinnedOwner.isFetching)
	const [title, setTitle] = useState("")
	const [uploadBlocked, setUploadBlocked] = useState(false)
	const [choosingFile, setChoosingFile] = useState(false)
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
			void navigate({
				to: "/sessions/new",
				search:
					initialAgent === undefined
						? {}
						: { agent: initialAgent.id, agent_version: initialAgent.version },
				replace: true,
			})
		}
	}
	const attachFile = (id: string) => {
		if (id === fileId) {
			return
		}
		setOtherDrafts((drafts) =>
			drafts.some((draft) => draft.key === id)
				? drafts
				: [...drafts, { type: "file", key: id, fileId: id, mountPath: "" }],
		)
	}
	const mountChecks = useMountChecks(resources)
	const mountErrors = resourceMountErrors(resources, mountChecks)
	const ready =
		agentId !== "" &&
		!checkingPinnedOwner &&
		environmentId !== "" &&
		mountErrors.size === 0 &&
		resources.every(
			(resource) =>
				namesResource(resource) &&
				checkoutError(resource) === undefined &&
				(resource.type === "github_repository" ||
					mountChecks.get(resource.key)?.state === "active"),
		)
	const [picked, setPicked] = useState<{
		readonly agentId: string
		readonly vaultIds: ReadonlyArray<string>
		readonly explicit: ExplicitCredentials
		readonly forMachine: boolean
		readonly machine: MachineChoices
	}>({
		agentId: "",
		vaultIds: NO_VAULTS,
		explicit: NO_CREDENTIALS,
		forMachine: false,
		machine: NO_MACHINE_CREDENTIALS,
	})
	const mine = picked.agentId === (chosenAgent ?? agentId) ? picked : undefined
	const vaultIds = mine?.vaultIds ?? NO_VAULTS
	const explicit = mine?.explicit ?? NO_CREDENTIALS
	const forMachine = mine?.forMachine ?? false
	const machine = mine?.machine ?? NO_MACHINE_CREDENTIALS
	const setVaultIds = (ids: ReadonlyArray<string>) =>
		setPicked({ agentId, vaultIds: ids, explicit, forMachine, machine })
	const setExplicit = (next: ExplicitCredentials) =>
		setPicked({ agentId, vaultIds, explicit: next, forMachine, machine })
	const setForMachine = (next: boolean) =>
		setPicked({
			agentId,
			vaultIds,
			explicit,
			forMachine: next,
			machine: next ? machine : NO_MACHINE_CREDENTIALS,
		})
	const setMachine = (next: MachineChoices) =>
		setPicked({ agentId, vaultIds, explicit, forMachine, machine: next })
	const shown = agents.find((option) => option.id === agentId)
	const servers = credentialServers(shown)
	const usesVaults = servers.length > 0 || forMachine
	const vaultList = useVaultList(usesVaults)
	const chosenVaults = usesVaults ? vaultIds : NO_VAULTS
	const chosenCredentials = usesVaults ? explicit : NO_CREDENTIALS
	const choices = useSessionChoices(servers, vaultList.items, chosenVaults, chosenCredentials)
	const machineCredentials = machineCredentialsInVaults(choices.credentials, chosenVaults)
	const blocked = hasGoneSelection(choices.gone)
	const unchecked = hasFailedLookup(choices.failed)
	const submittedTask = task.trim() === "" ? undefined : task
	const taskError =
		submittedTask !== undefined && submittedTask.length > MAX_MESSAGE_TEXT_LENGTH
			? `Enter up to ${MAX_MESSAGE_TEXT_LENGTH.toLocaleString("en-US")} UTF-16 code units.`
			: undefined
	const submittedTitle = title.trim() === "" ? null : title.trim()
	const intent = JSON.stringify({
		agentId: chosenAgent ?? agentId,
		environmentId: chosenEnvironment ?? environmentId,
		task: submittedTask,
		title: submittedTitle,
		resources: resources.map(resourceIdentity),
		vaultIds,
		explicit,
		forMachine,
		machine,
	})
	const missingMachine = forMachine && goneMachine(machine, machineCredentials).length > 0
	const machineProblem = forMachine && hasMachineProblem(machine, machineCredentials)
	const [interrupted, setInterrupted] = useState<
		SessionSubmission & { readonly setupRefused: boolean }
	>()
	const setupUnavailable =
		(initialAgent?.id === chosenAgent && pinnedOwnerGone) ||
		(createdAgent !== undefined &&
			chosenAgent === createdAgent.id &&
			!agentOptions.items.some(({ id }) => id === createdAgent.id)) ||
		(createdEnvironment !== undefined &&
			chosenEnvironment === createdEnvironment.id &&
			!environmentOptions.items.some(({ id }) => id === createdEnvironment.id))
	const retry =
		interrupted?.intent === intent && !(interrupted.setupRefused && setupUnavailable)
			? interrupted
			: undefined
	const canStart =
		!uploadBlocked &&
		taskError === undefined &&
		(retry !== undefined ||
			(ready && !machineProblem && !missingMachine && !blocked && !unchecked && !choices.checking))
	const refreshCreatedChoice = (
		kind: "agents" | "environments",
		createdId: string | undefined,
		submittedId: string,
	) => {
		if (createdId !== submittedId) {
			return false
		}
		void queryClient.invalidateQueries({ queryKey: createdChoiceKey(kind, createdId), exact: true })
		return true
	}
	const startKey = useSubmissionKey()
	const start = useAction(
		async (submission: SessionSubmission) => {
			try {
				const session = await checkfu.sessions.create(submission.body, submission.key)
				startKey.settle()
				setInterrupted(undefined)
				return session
			} catch (error) {
				if (!(error instanceof ApiError) || error.status >= 500) {
					setInterrupted((current) => ({
						...submission,
						setupRefused: current?.key === submission.key && current.setupRefused === true,
					}))
				}
				if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
					const { agent, environment_id } = submission.body
					const id = typeof agent === "string" ? agent : agent.id
					const isPinnedOwner = initialAgent?.id === id
					if (isPinnedOwner) {
						void queryClient.invalidateQueries({ queryKey: pinnedOwnerQuery.queryKey, exact: true })
					}
					const agentRefresh = refreshCreatedChoice("agents", createdAgent?.id, id)
					const environmentRefresh = refreshCreatedChoice(
						"environments",
						createdEnvironment?.id,
						environment_id,
					)
					if (error.status === 409 && (agentRefresh || environmentRefresh || isPinnedOwner)) {
						setInterrupted((current) =>
							current?.key === submission.key ? { ...current, setupRefused: true } : current,
						)
					}
				}
				if (
					error instanceof ApiError &&
					(error.status === 404 ||
						(error.status === 400 && error.code === ERROR_CODES.machineCredentialInvalid))
				) {
					setInterrupted((current) => (current?.key === submission.key ? undefined : current))
					startKey.settle()
				}
				if (error instanceof ApiError && error.status === 404) {
					for (const resource of submission.body.resources ?? []) {
						if (resource.type === "file") {
							void queryClient.invalidateQueries({
								queryKey: fileQuery(resource.file_id).queryKey,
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
			then: (session) =>
				void navigate({ to: "/sessions/$sessionId", params: { sessionId: session.id } }),
		},
	)
	const submit = () => {
		if (!canStart || start.blocked) {
			return
		}
		const mounts = resources.length === 0 ? {} : { resources: resources.map(resourceBody) }
		if (retry !== undefined) {
			start.run({ ...retry, body: { ...retry.body, ...mounts } })
			return
		}
		const body: SessionSubmission["body"] = {
			agent:
				shown === undefined ? agentId : { type: "agent", id: shown.id, version: shown.version },
			environment_id: environmentId,
			title: submittedTitle,
			...(submittedTask === undefined
				? {}
				: {
						initial_events: [
							{ type: "user.message", content: [{ type: "text", text: submittedTask }] },
						],
					}),
			...mounts,
			...bindingsOf(servers, chosenVaults, chosenCredentials, choices.credentials),
			...(forMachine ? machineCredentialsOf(machine, machineCredentials) : {}),
		}
		start.run({ intent, body, key: startKey.keyFor(intent) })
	}
	const startError = placeError(
		start.receipt === undefined ? start.error : undefined,
		start.errorCode,
		servers,
	)
	return (
		<>
			<ActionReceipt receipt={start.receipt} href={(id) => `/sessions/${encodeURIComponent(id)}`} />
			<PageHeader title="New session" breadcrumb={<Link to="/sessions">Sessions</Link>} />
			<div {...stylex.props(styles.body)}>
				<Field
					label="Task"
					description="Optional. The first message sent when this session starts."
					error={taskError}
				>
					<Textarea
						rows={4}
						disabled={start.blocked}
						aria-invalid={taskError !== undefined}
						placeholder="Describe what you want the agent to do"
						value={task}
						onChange={(event) => setTask(event.target.value)}
					/>
				</Field>
			</div>
			{retry === undefined && (needsAgent || needsEnvironment) ? (
				<Suspense fallback={<p role="status">Loading session setup…</p>}>
					<SessionSetup
						agent={needsAgent}
						environment={needsEnvironment}
						onStartAgent={() => setCreatingAgent(true)}
						onStartEnvironment={() => setCreatingEnvironment(true)}
						onAgentRefused={() => setCreatingAgent(false)}
						onEnvironmentRefused={() => setCreatingEnvironment(false)}
						onAgentCreated={selectAgent}
						onEnvironmentCreated={selectEnvironment}
						onUseAgent={firstAgent === undefined ? undefined : () => selectAgent(firstAgent)}
						onUseEnvironment={
							firstEnvironment === undefined ? undefined : () => selectEnvironment(firstEnvironment)
						}
					/>
				</Suspense>
			) : (
				<form
					{...stylex.props(styles.form)}
					onSubmit={(event) => {
						event.preventDefault()
						submit()
					}}
				>
					<fieldset disabled={start.blocked} {...stylex.props(styles.fields)}>
						<OptionPicker
							label="Agent"
							noun="agents"
							placeholder="Choose an agent"
							options={agentOptions}
							value={agent}
							onChange={setAgentId}
							describe={(agent) => `${agent.name} v${agent.version} (${agent.model.id})`}
							showIdsForMatchingLabels
						/>
						{checkingPinnedOwner ? (
							pinnedOwner.isError && !pinnedOwner.isFetching ? (
								<Callout tone="error">
									<p>Could not check this Agent.</p>
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() => void pinnedOwner.refetch()}
									>
										Retry Agent check
									</Button>
								</Callout>
							) : (
								<p {...stylex.props(ui.hint)} role="status">
									Checking the Agent…
								</p>
							)
						) : null}
						<OptionPicker
							label="Environment"
							noun="environments"
							placeholder="Choose an environment"
							options={environmentOptions}
							value={environment}
							onChange={setEnvironmentId}
							describe={(environment) => environment.name}
							showIdsForMatchingLabels
						/>
						<Field label="Title">
							<Input value={title} onChange={(event) => setTitle(event.target.value)} />
						</Field>
						<Suspense fallback={<p role="status">Loading resource editor…</p>}>
							<ResourcesEditor
								drafts={resources}
								checks={mountChecks}
								mountErrors={mountErrors}
								onChange={setResources}
							/>
						</Suspense>
						<Suspense fallback={<p role="status">Loading file upload…</p>}>
							<FileUpload
								onBlockedChange={setUploadBlocked}
								onUploaded={(file) => attachFile(file.id)}
							/>
						</Suspense>
						<Button
							type="button"
							size="sm"
							variant="outline"
							aria-expanded={choosingFile}
							onClick={() => setChoosingFile(!choosingFile)}
						>
							{choosingFile ? "Close saved Files" : "Choose a saved File"}
						</Button>
						{choosingFile ? (
							<Suspense fallback={<p role="status">Loading saved Files…</p>}>
								<SavedFilePicker
									excluded={
										new Set(
											resources.flatMap((resource) =>
												resource.type === "file" ? [resource.fileId] : [],
											),
										)
									}
									onChoose={(id) => {
										attachFile(id)
										setChoosingFile(false)
									}}
								/>
							</Suspense>
						) : null}
						<label {...stylex.props(styles.row)}>
							<input
								type="checkbox"
								checked={forMachine}
								onChange={(event) => setForMachine(event.target.checked)}
							/>
							Use vault credentials from the session&apos;s machine (command line tools)
						</label>
						<Suspense fallback={<p role="status">Loading credential choices…</p>}>
							<SessionCredentialFields
								agent={agents.find((option) => option.id === agentId)}
								vaultList={vaultList}
								vaultIds={chosenVaults}
								onVaults={setVaultIds}
								explicit={chosenCredentials}
								onExplicit={setExplicit}
								error={startError}
								forMachine={forMachine}
							/>
						</Suspense>
						{forMachine ? (
							<Suspense fallback={<p role="status">Loading machine credentials…</p>}>
								<MachineCredentialFields
									credentials={machineCredentials}
									vaults={vaultList.items}
									machine={machine}
									checking={choices.checking}
									requireAvailable
									onMachine={setMachine}
								/>
							</Suspense>
						) : null}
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
							<p {...stylex.props(ui.controlHint)}>Checking your choices…</p>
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
