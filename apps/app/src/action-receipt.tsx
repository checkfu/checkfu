import * as stylex from "@stylexjs/stylex"
import { ui } from "@checkfu/ui/layout-styles"
import { space } from "@checkfu/ui/tokens.stylex"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Link } from "@tanstack/react-router"
import { useMutation } from "@tanstack/react-query"
import { isSignedOut } from "./api.ts"
import type { AcceptedReceipt } from "./api.ts"

const styles = stylex.create({
	notice: {
		marginBottom: space.xl,
		maxWidth: "42rem",
	},
	row: {
		marginTop: space.md,
		display: "flex",
		alignItems: "center",
		gap: space.lg,
	},
})

export function ActionReceipt({
	receipt,
	href,
	onVisible,
}: {
	readonly receipt: AcceptedReceipt | undefined
	readonly href?: (id: string) => string
	readonly onVisible?: () => void | Promise<void>
}) {
	return receipt === undefined ? null : (
		<Receipt key={receipt.id} receipt={receipt} href={href} onVisible={onVisible} />
	)
}

function Receipt({
	receipt,
	href,
	onVisible,
}: {
	readonly receipt: AcceptedReceipt
	readonly href?: ((id: string) => string) | undefined
	readonly onVisible?: (() => void | Promise<void>) | undefined
}) {
	const status = useMutation({
		onSuccess: (outcome) => (outcome === "visible" ? onVisible?.() : undefined),
		mutationFn: () =>
			receipt.check().then(
				(visible) => (visible ? ("visible" as const) : ("pending" as const)),
				(error: unknown) => (isSignedOut(error) ? ("signed-out" as const) : ("pending" as const)),
			),
	})
	const ready = status.data === "visible"
	const detail = ready && href !== undefined ? href(receipt.id) : undefined
	const inform =
		status.data === "signed-out" || (status.data === undefined && isSignedOut(receipt.cause))
	return (
		<Callout tone="info" xstyle={styles.notice}>
			<p role="status">
				Change accepted for <code {...stylex.props(ui.breakAnywhere)}>{receipt.id}</code>.{" "}
				{ready
					? "The change is now visible."
					: inform
						? "Sign in again before checking this change."
						: "The change is not visible yet."}
			</p>
			<div {...stylex.props(styles.row)}>
				<Button
					type="button"
					variant="outline"
					size="sm"
					disabled={status.isPending}
					onClick={() => status.mutate()}
				>
					{status.isPending ? "Checking…" : "Check change"}
				</Button>
				{!ready && inform ? (
					<Link
						{...stylex.props(ui.underlined)}
						to="/sign-in"
						target="_blank"
						rel="noopener noreferrer"
					>
						Sign in (new tab)
					</Link>
				) : null}
				{detail === undefined ? null : (
					<a {...stylex.props(ui.underlined)} href={detail}>
						Open resource
					</a>
				)}
			</div>
		</Callout>
	)
}
