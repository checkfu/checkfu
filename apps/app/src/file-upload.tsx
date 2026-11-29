import { MAX_FILE_BYTES } from "@checkfu/sdk/Limits"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { useState } from "react"
import type * as React from "react"
import { useAction, useSubmissionKey } from "./use-action.ts"

interface UploadedFile {
	readonly id: string
	readonly filename: string
}

const isUploadedFile = (value: unknown): value is UploadedFile =>
	typeof value === "object" &&
	value !== null &&
	"id" in value &&
	typeof value.id === "string" &&
	"filename" in value &&
	typeof value.filename === "string"

export async function uploadFile(file: File, idempotencyKey: string): Promise<UploadedFile> {
	if (file.size > MAX_FILE_BYTES) {
		throw new Error(`A file may be at most ${MAX_FILE_BYTES / 1024 / 1024} MiB.`)
	}
	const query = new URLSearchParams({
		filename: file.name,
		content_type: file.type || "application/octet-stream",
	})
	const response = await fetch(`/v1/files?${query}`, {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "idempotency-key": idempotencyKey },
		body: file,
	})
	if (response.status === 401) {
		throw new Error("Sign in again to upload files.")
	}
	if (!response.ok) {
		throw new Error(`The file could not be uploaded (${response.status}). Retry the upload.`)
	}
	const saved: unknown = await response.json()
	if (!isUploadedFile(saved)) {
		throw new Error("The upload returned an unreadable file. Retry the upload.")
	}
	return saved
}

export function FileUpload({
	onUploaded,
	onBlockedChange,
}: {
	readonly onUploaded: (file: UploadedFile) => void
	readonly onBlockedChange: (blocked: boolean) => void
}): React.JSX.Element {
	const [file, setFile] = useState<File>()
	const [selection, setSelection] = useState(0)
	const [inputKey, setInputKey] = useState(0)
	const key = useSubmissionKey()
	const upload = useAction(
		async (chosen: File, revision: number) => {
			onBlockedChange(true)
			return uploadFile(chosen, key.keyFor({ selection: revision }))
		},
		{
			then: (saved) => {
				key.settle()
				setFile(undefined)
				setSelection((value) => value + 1)
				setInputKey((value) => value + 1)
				onUploaded(saved)
				onBlockedChange(false)
			},
		},
	)
	return (
		<div className="space-y-2 rounded-lg border p-3">
			<Field
				label="Attach a file"
				description="Uploaded files are mounted read-only under /mnt/session/uploads."
			>
				<Input
					key={inputKey}
					type="file"
					disabled={upload.pending}
					onChange={(event) => {
						const chosen = event.target.files?.[0]
						setFile(chosen)
						setSelection(selection + 1)
						if (chosen !== undefined) {
							upload.run(chosen, selection + 1)
						} else {
							onBlockedChange(false)
						}
					}}
				/>
			</Field>
			{file === undefined ? null : (
				<div className="flex gap-2">
					<Button
						type="button"
						size="sm"
						disabled={upload.pending}
						onClick={() => upload.run(file, selection)}
					>
						{upload.pending ? `Uploading ${file.name}…` : `Retry ${file.name}`}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={upload.pending}
						onClick={() => {
							setFile(undefined)
							setInputKey((value) => value + 1)
							onBlockedChange(false)
						}}
					>
						Cancel attachment
					</Button>
				</div>
			)}
			{file === undefined || upload.error === undefined ? null : (
				<Callout tone="error">{upload.error}</Callout>
			)}
		</div>
	)
}
