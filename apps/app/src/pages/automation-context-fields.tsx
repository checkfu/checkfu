import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { font, space } from "@checkfu/ui/tokens.stylex"
import type { JsonAgent } from "@checkfu/sdk/client"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Select } from "@checkfu/ui/input"
import { lazy, Suspense } from "react"
import type * as React from "react"
import type { AutomationContext } from "../automation-context.ts"
import type { useAutomationContext } from "./automation-context-state.ts"
import { credentialServers, placeError } from "./session-credential-choices.ts"

const styles = stylex.create({
	stack: {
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

const FileUpload = lazy(async () => ({ default: (await import("../file-upload.tsx")).FileUpload }))

export function AutomationContextFields({
	context,
	onChange,
	agent,
	state,
	onUploadBlocked,
	error,
}: {
	readonly context: AutomationContext
	readonly onChange: (update: (context: AutomationContext) => AutomationContext) => void
	readonly agent: JsonAgent | undefined
	readonly state: ReturnType<typeof useAutomationContext>
	readonly onUploadBlocked: (blocked: boolean) => void
	readonly error: string | undefined
}): React.JSX.Element {
	return (
		<div {...stylex.props(styles.stack)}>
			<Suspense fallback={<p role="status">Loading resource editor…</p>}>
				<ResourcesEditor
					drafts={context.resources}
					checks={state.checks}
					mountErrors={state.errors}
					onChange={(resources) => onChange((current) => ({ ...current, resources }))}
					repositoryTokens={false}
				/>
			</Suspense>
			<Suspense fallback={<p role="status">Loading file upload…</p>}>
				<FileUpload
					onBlockedChange={onUploadBlocked}
					onUploaded={(file) =>
						onChange((current) => ({
							...current,
							resources: [
								...current.resources,
								{ type: "file", fileId: file.id, key: file.id, mountPath: "" },
							],
						}))
					}
				/>
			</Suspense>
			<label {...stylex.props(styles.row)}>
				<input
					type="checkbox"
					checked={context.forMachine}
					onChange={(event) => {
						const forMachine = event.target.checked
						onChange((current) => ({
							...current,
							forMachine,
							machine: forMachine ? current.machine : {},
						}))
					}}
				/>
				Use vault credentials from each run&apos;s machine (command line tools)
			</label>
			<Suspense fallback={<p role="status">Loading credential choices…</p>}>
				<SessionCredentialFields
					forMachine={context.forMachine}
					agent={agent}
					vaultList={state.vaultList}
					vaultIds={context.vaultIds}
					onVaults={(vaultIds) => onChange((current) => ({ ...current, vaultIds }))}
					explicit={state.explicit}
					onExplicit={(explicit) =>
						onChange((current) => ({
							...current,
							bindings: Object.entries(explicit).map(([mcp_server_name, binding]) => ({
								mcp_server_name,
								...binding,
							})),
						}))
					}
					error={placeError(error, undefined, credentialServers(agent))}
				/>
			</Suspense>
			{context.forMachine ? (
				<Suspense fallback={<p role="status">Loading machine credentials…</p>}>
					<MachineCredentialFields
						credentials={state.machineCredentials}
						vaults={state.vaultList.items}
						machine={context.machine}
						checking={state.choices.checking}
						requireAvailable={state.requiresMachineReview}
						onMachine={(machine) => onChange((current) => ({ ...current, machine }))}
					/>
				</Suspense>
			) : null}
			{state.unused.map((binding) => (
				<Callout key={binding.mcp_server_name} tone="error">
					{binding.mcp_server_name} is not in the selected agent.
					<Button
						type="button"
						size="sm"
						variant="ghost"
						onClick={() =>
							onChange((current) => ({
								...current,
								bindings: current.bindings.filter(
									(item) => item.mcp_server_name !== binding.mcp_server_name,
								),
							}))
						}
					>
						Remove binding
					</Button>
				</Callout>
			))}
			<Field
				label="Application tools"
				description="Tools that need human approval are refused in scheduled runs."
			>
				<Select
					value={context.customTools}
					onChange={(event) =>
						onChange((current) => ({
							...current,
							customTools: event.target.value === "wait" ? "wait" : "refuse",
						}))
					}
				>
					<option value="refuse">Refuse tools that need an application response</option>
					<option value="wait">Wait for my application to respond</option>
				</Select>
			</Field>
			{state.choices.checking ? (
				<p role="status" {...stylex.props(ui.hint)}>
					Checking credentials…
				</p>
			) : null}
		</div>
	)
}
