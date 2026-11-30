import { ui } from "@checkfu/ui/layout-styles"
import * as stylex from "@stylexjs/stylex"
import { space } from "@checkfu/ui/tokens.stylex"
import { AppShell } from "@checkfu/ui/app-shell"
import { Button } from "@checkfu/ui/button"
import { Callout } from "@checkfu/ui/callout"
import { Logo } from "@checkfu/ui/logo"
import { shellStyles } from "@checkfu/ui/shell-styles"
import { ThemeToggle } from "@checkfu/ui/theme"
import { useQueryClient } from "@tanstack/react-query"
import {
	Link,
	Navigate,
	Outlet,
	useNavigate,
	useRouter,
	useRouterState,
} from "@tanstack/react-router"
import type { ErrorComponentProps } from "@tanstack/react-router"
import {
	BotIcon,
	BoxIcon,
	CalendarClockIcon,
	DatabaseIcon,
	FileStackIcon,
	KeyRoundIcon,
	LogOutIcon,
	MessagesSquareIcon,
	PlugIcon,
	WebhookIcon,
} from "lucide-react"
import type * as React from "react"
import { errorMessage, isSignedOut, signOut } from "../api.ts"
import { signInSearch } from "../return-to.ts"
import { useAction } from "../use-action.ts"

const styles = stylex.create({
	logo: {
		height: space.page,
		width: "auto",
	},
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
})

const navigation = [
	{ path: "/sessions", label: "Sessions", Icon: MessagesSquareIcon },
	{ path: "/agents", label: "Agents", Icon: BotIcon },
	{ path: "/environments", label: "Environments", Icon: BoxIcon },
	{ path: "/automations", label: "Automations", Icon: CalendarClockIcon },
	{ path: "/artifacts", label: "Artifacts", Icon: FileStackIcon },
	{ path: "/memory-stores", label: "Memory", Icon: DatabaseIcon },
	{ path: "/vaults", label: "Vaults", Icon: KeyRoundIcon },
	{ path: "/integrations", label: "Integrations", Icon: PlugIcon },
	{ path: "/webhooks", label: "Webhooks", Icon: WebhookIcon },
] as const

export function Layout(): React.JSX.Element {
	const navigate = useNavigate()
	const pathname = useRouterState({ select: (state) => state.location.pathname })
	const queryClient = useQueryClient()
	const signOutAction = useAction(
		async () => {
			await signOut()
			queryClient.clear()
		},
		{ then: () => void navigate({ to: "/sign-in" }) },
	)
	return (
		<AppShell
			brand={
				<Link to="/sessions" aria-label="Checkfu home">
					<Logo xstyle={styles.logo} />
				</Link>
			}
			nav={navigation.map(({ path, label, Icon }) => {
				const active = pathname === path || pathname.startsWith(`${path}/`)
				return (
					<Link
						key={path}
						to={path}
						{...stylex.props(shellStyles.link, active && shellStyles.current)}
					>
						<Icon {...stylex.props(ui.icon)} /> {label}
					</Link>
				)
			})}
			footer={
				<>
					<ThemeToggle />
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Sign out"
						disabled={signOutAction.pending}
						onClick={() => signOutAction.run()}
					>
						<LogOutIcon {...stylex.props(ui.icon)} />
					</Button>
				</>
			}
		>
			{signOutAction.error === undefined ? null : (
				<Callout tone="error">{signOutAction.error}</Callout>
			)}
			<Outlet />
		</AppShell>
	)
}

export function RouteError({ error }: ErrorComponentProps): React.JSX.Element {
	const router = useRouter()
	if (isSignedOut(error)) {
		return <Navigate to="/sign-in" search={signInSearch(router.state.location.href)} replace />
	}
	return (
		<div {...stylex.props(styles.stack)}>
			<Callout tone="error">{errorMessage(error)}</Callout>
			<Button variant="outline" size="sm" onClick={() => void router.invalidate()}>
				Try again
			</Button>
		</div>
	)
}
