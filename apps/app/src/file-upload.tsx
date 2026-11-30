import * as stylex from "@stylexjs/stylex"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { MAX_FILE_BYTES } from "@checkfu/sdk/Limits"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Field } from "@checkfu/ui/field"
import { Input } from "@checkfu/ui/input"
import { useMountEffect } from "@checkfu/ui/use-mount-effect"
import { useMutation } from "@tanstack/react-query"
import { useRef, useState } from "react"
import type * as React from "react"
import { errorMessage } from "./api.ts"
import { useSubmissionKey } from "./use-action.ts"

const styles = stylex.create({
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.lg,
	},
	row: {
		display: "flex",
		gap: space.md,
	},
})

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

async function uploadFile(
	file: File,
	idempotencyKey: string,
	signal: AbortSignal,
): Promise<UploadedFile> {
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
		signal,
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
	const selection = useRef(0)
	const [inputKey, setInputKey] = useState(0)
	const key = useSubmissionKey()
	const active = useRef<AbortController>(undefined)
	useMountEffect(() => {
		return () => {
			if (active.current !== undefined) {
				active.current.abort()
				active.current = undefined
				onBlockedChange(false)
			}
		}
	})
	const upload = useMutation({
		networkMode: "always",
		mutationFn: ({
			file,
			id,
			controller,
		}: {
			file: File
			id: string
			controller: AbortController
		}) => uploadFile(file, id, controller.signal),
		onSuccess: (saved, { controller }) => {
			if (active.current !== controller) {
				return
			}
			active.current = undefined
			key.settle()
			setFile(undefined)
			setInputKey((value) => value + 1)
			onUploaded(saved)
			onBlockedChange(false)
		},
	})
	const attach = (chosen: File, revision: number) => {
		active.current?.abort()
		const controller = new AbortController()
		active.current = controller
		onBlockedChange(true)
		upload.mutate({ file: chosen, id: key.keyFor({ selection: revision }), controller })
	}
	const cancel = () => {
		active.current?.abort()
		active.current = undefined
		upload.reset()
		key.settle()
		setFile(undefined)
		setInputKey((value) => value + 1)
		onBlockedChange(false)
	}
	return (
		<div {...stylex.props(styles.stack)}>
			<Field
				label="Attach a file"
				description="Uploaded files are mounted read-only under /mnt/session/uploads."
			>
				<Input
					key={inputKey}
					type="file"
					disabled={upload.isPending}
					onChange={(event) => {
						const chosen = event.target.files?.[0]
						setFile(chosen)
						selection.current += 1
						if (chosen !== undefined) {
							attach(chosen, selection.current)
						} else {
							cancel()
						}
					}}
				/>
			</Field>
			{file === undefined ? null : (
				<div {...stylex.props(styles.row)}>
					<Button
						type="button"
						size="sm"
						disabled={upload.isPending}
						onClick={() => attach(file, selection.current)}
					>
						{upload.isPending ? `Uploading ${file.name}…` : `Retry ${file.name}`}
					</Button>
					<Button type="button" size="sm" variant="ghost" onClick={cancel}>
						Cancel attachment
					</Button>
				</div>
			)}
			{file === undefined || upload.error === null ? null : (
				<Callout tone="error">{errorMessage(upload.error)}</Callout>
			)}
		</div>
	)
}
