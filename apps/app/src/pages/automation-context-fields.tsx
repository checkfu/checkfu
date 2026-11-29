import type { JsonAgent } from "@checkfu/sdk/client"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Select } from "@checkfu/ui/input"
import { lazy, Suspense } from "react"
import type * as React from "react"
import type { AutomationContext } from "../automation-context.ts"
import type { useAutomationContext } from "./automation-context-state.ts"
import { MachineCredentialFields } from "./machine-credentials.tsx"
import { ResourcesEditor } from "./resource-editor.tsx"
import { placeError, SessionCredentialFields } from "./session-bindings.tsx"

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
		<div className="space-y-4">
			<ResourcesEditor
				drafts={context.resources}
				checks={state.checks}
				mountErrors={state.errors}
				onChange={(resources) => onChange((current) => ({ ...current, resources }))}
				repositoryTokens={false}
			/>
			<Suspense fallback={<p role="status">Loading file upload…</p>}>
				<FileUpload
					onBlockedChange={onUploadBlocked}
					onUploaded={(file) =>
						onChange((current) => ({
							...current,
							resources: [
								...current.resources,
								{ type: "file", fileId: file.id, key: file.id, mountPath: file.filename },
							],
						}))
					}
				/>
			</Suspense>
			<label className="flex items-center gap-2 text-control">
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
				error={placeError(error, undefined, agent?.mcp_servers ?? [])}
			/>
			{context.forMachine ? (
				<MachineCredentialFields
					credentials={state.choices.credentials}
					vaults={state.vaultList.items}
					machine={context.machine}
					onMachine={(machine) => onChange((current) => ({ ...current, machine }))}
					checking={state.choices.checking}
				/>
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
				<p role="status" className="text-sm text-muted-foreground">
					Checking credentials…
				</p>
			) : null}
		</div>
	)
}
