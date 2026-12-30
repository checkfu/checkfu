import { spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { JsonObject } from "effect/Schema"

const BROWSER_START_MS = 60_000

// Chrome rejects an evaluation that is in flight when the page navigates; the next attempt reads the new page.
const NAVIGATION_RACES = [
	"Inspected target navigated or closed",
	"Cannot find context with specified id",
]

export const until = async <A>(
	attempt: () => A | Promise<A>,
	label: string,
	within = 20_000,
): Promise<NonNullable<A>> => {
	const stop = performance.now() + within
	while (performance.now() < stop) {
		const value = await Promise.resolve()
			.then(attempt)
			.catch((error: unknown) => {
				if (
					error instanceof Error &&
					NAVIGATION_RACES.some((text) => error.message.includes(text))
				) {
					return undefined
				}
				throw error
			})
		if (value !== null && value !== undefined && value !== false) {
			return value
		}
		await delay(10)
	}
	throw new Error(`Timed out waiting for ${label}.`)
}

interface ProtocolResult {
	readonly identifier?: string
	readonly root?: { readonly nodeId: number }
	readonly nodeId?: number
	readonly result?: { readonly value?: unknown }
	readonly exceptionDetails?: { readonly text: string }
}

interface DownloadProgress {
	readonly guid: string
	readonly state: "inProgress" | "completed" | "canceled"
}
const isDownloadProgress = (value: unknown): value is DownloadProgress =>
	typeof value === "object" &&
	value !== null &&
	"guid" in value &&
	typeof value.guid === "string" &&
	"state" in value &&
	(value.state === "inProgress" || value.state === "completed" || value.state === "canceled")

const PAGE_STATE = `JSON.stringify({
	href: location.href,
	main: document.querySelector("main")?.innerText.slice(0, 1000) ?? null,
})`

const redactSigningSecrets = (text: string) =>
	text.replaceAll(/whsec_[\w+/=-]+/gu, "[signing secret]")

// Chrome asks to confirm leaving only once the user has acted on the page.
const PAGE_LETS_GO = `!navigator.userActivation.hasBeenActive ||
	window.dispatchEvent(new Event("beforeunload", { cancelable: true }))`

const isMainFrame = (value: unknown) =>
	typeof value === "object" &&
	value !== null &&
	"frame" in value &&
	typeof value.frame === "object" &&
	value.frame !== null &&
	!("parentId" in value.frame)

const isRefusal = (value: unknown) =>
	typeof value === "object" && value !== null && "result" in value && value.result === false

const requestOf = (value: unknown) =>
	typeof value === "object" &&
	value !== null &&
	"requestId" in value &&
	typeof value.requestId === "string" &&
	"request" in value &&
	typeof value.request === "object" &&
	value.request !== null &&
	"url" in value.request &&
	typeof value.request.url === "string"
		? { id: value.requestId, url: value.request.url }
		: undefined

const requestIdOf = (value: unknown) =>
	typeof value === "object" &&
	value !== null &&
	"requestId" in value &&
	typeof value.requestId === "string"
		? value.requestId
		: undefined

const pathOf = (url: string) => {
	const { pathname, search } = new URL(url)
	return pathname + search
}

interface ProtocolReply {
	readonly method?: string
	readonly params?: unknown
	readonly id?: number
	readonly result?: ProtocolResult
	readonly error?: { readonly message: string }
}

export const openDevtools = async (url: string) => {
	const socket = new WebSocket(url)
	try {
		await new Promise<void>((open, reject) => {
			const timeout = setTimeout(() => reject(new Error("Browser debugger did not connect.")), 5000)
			socket.addEventListener(
				"open",
				() => {
					clearTimeout(timeout)
					open()
				},
				{ once: true },
			)
			socket.addEventListener(
				"error",
				() => {
					clearTimeout(timeout)
					reject(new Error("Could not open the browser"))
				},
				{ once: true },
			)
		})
	} catch (error) {
		socket.close()
		throw error
	}
	let nextId = 0
	const replies = new Map<
		number,
		ReturnType<typeof Promise.withResolvers<ProtocolResult | undefined>>
	>()
	const listeners = new Set<(progress: DownloadProgress) => void>()
	const eventListeners = new Map<string, Set<(params: unknown) => void>>()
	const errors: Array<string> = []
	const unanswered = new Map<string, { readonly url: string; readonly at: number }>()
	let dialog: string | undefined
	let documents = 0
	let loaded = false
	let refusedDialogs = 0

	socket.addEventListener("message", (event) => {
		const frame = JSON.parse(String(event.data)) as ProtocolReply
		if (frame.id === undefined) {
			if (frame.method === "Network.requestWillBeSent") {
				const request = requestOf(frame.params)
				if (request !== undefined) {
					unanswered.set(request.id, { url: request.url, at: performance.now() })
				}
			}
			if (frame.method === "Network.loadingFinished" || frame.method === "Network.loadingFailed") {
				const id = requestIdOf(frame.params)
				if (id !== undefined) {
					unanswered.delete(id)
				}
			}
			if (frame.method === "Page.javascriptDialogOpening") {
				dialog = JSON.stringify(frame.params).slice(0, 500)
			}
			if (frame.method === "Page.frameNavigated" && isMainFrame(frame.params)) {
				documents++
				loaded = false
			}
			if (frame.method === "Page.loadEventFired") {
				loaded = true
			}
			if (frame.method === "Page.javascriptDialogClosed") {
				dialog = undefined
				if (isRefusal(frame.params)) {
					refusedDialogs++
				}
			}
			if (frame.method === "Runtime.exceptionThrown" || frame.method === "Log.entryAdded") {
				errors.push(JSON.stringify(frame.params).slice(0, 2000))
				if (errors.length > 20) {
					errors.shift()
				}
			}
			if (frame.method === "Browser.downloadProgress" && isDownloadProgress(frame.params)) {
				for (const listener of listeners) {
					listener(frame.params)
				}
			}
			for (const listener of eventListeners.get(frame.method ?? "") ?? []) {
				listener(frame.params)
			}
			return
		}
		const pending = replies.get(frame.id)
		replies.delete(frame.id)
		if (frame.error === undefined) {
			pending?.resolve(frame.result)
		} else {
			pending?.reject(new Error(frame.error.message))
		}
	})
	socket.addEventListener("close", () => {
		for (const pending of replies.values()) {
			pending.reject(new Error("Browser closed"))
		}
		replies.clear()
	})
	const request = async (method: string, params: JsonObject) => {
		const id = ++nextId
		const pending = Promise.withResolvers<ProtocolResult | undefined>()
		const timeout = setTimeout(
			() => pending.reject(new Error("Browser did not answer " + method)),
			5000,
		)
		replies.set(id, pending)
		try {
			socket.send(JSON.stringify({ id, method, params }))
			return await pending.promise
		} finally {
			clearTimeout(timeout)
			replies.delete(id)
		}
	}
	const evaluate = async <A>(expression: string): Promise<A> => {
		const value = await request("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		})
		if (value?.result === undefined || value.exceptionDetails !== undefined) {
			throw new Error(`Browser evaluation failed: ${JSON.stringify(value?.exceptionDetails)}`)
		}
		return value.result.value as A
	}
	// The API has a save before the page hears about it, and leaving in between opens a dialog that
	// blocks every later command. A test that listens for the dialog answers it itself.
	const pageLetsGo = async () => {
		if (!eventListeners.has("Page.javascriptDialogOpening")) {
			await until(() => evaluate<boolean>(PAGE_LETS_GO), "the page to have no unsaved changes")
		}
	}
	const send = async (method: string, params: JsonObject = {}) => {
		if (method === "Page.reload") {
			throw new Error("Call reload(), which waits for the new page.")
		}
		if (method === "Page.navigate") {
			await pageLetsGo()
		}
		return request(method, params)
	}
	// Chrome answers `Page.navigate` once the new page has replaced the old one, but `Page.reload` at
	// once, and the old page can still answer the next read. A person who stays ends the wait too.
	const reload = async (params: JsonObject = {}) => {
		await pageLetsGo()
		const before = documents
		const refused = refusedDialogs
		await request("Page.reload", params)
		await until(
			() => (documents > before && loaded) || refusedDialogs > refused,
			"the reloaded page",
		)
	}
	return {
		errors,
		onDownloadProgress: (listener: (progress: DownloadProgress) => void) => {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		onEvent: (method: string, listener: (params: unknown) => void) => {
			const handlers = eventListeners.get(method) ?? new Set()
			handlers.add(listener)
			eventListeners.set(method, handlers)
		},
		send,
		reload,
		evaluate,
		// Where the page stopped: its URL and text, the requests it is still waiting on, and its errors.
		pageState: async () => {
			const page = redactSigningSecrets(await evaluate<string>(PAGE_STATE).catch(String))
			const now = performance.now()
			const pending = [...unanswered.values()].map(
				({ url, at }) => `${pathOf(url)} for ${Math.round(now - at)} ms`,
			)
			const pageErrors = redactSigningSecrets(JSON.stringify(errors.slice(-5)))
			const open = dialog === undefined ? "" : `\nOpen dialog: ${dialog}`
			return `Page: ${page}${open}\nUnanswered requests: ${JSON.stringify(pending)}\nPage errors: ${pageErrors}`
		},
		close: () => socket.close(),
	}
}

export const enterDashboardKey = async (
	{ evaluate, send }: Pick<Awaited<ReturnType<typeof openDevtools>>, "evaluate" | "send">,
	key: string,
) => {
	await until(
		() =>
			evaluate<boolean>(`(() => {
			const field = document.querySelector('input[name="key"]')
			if (location.pathname !== "/sign-in" || !field || field.disabled) return false
			field.focus()
			return document.activeElement === field
		})()`),
		"the API key field on the sign-in page",
	)
	await send("Input.insertText", { text: key })
}

type ChromeTab = Awaited<ReturnType<typeof openDevtools>>

export const reserveVerticalScrollGutter = async ({ evaluate }: Pick<ChromeTab, "evaluate">) => {
	await evaluate(`(() => {
		const scrollbar = new CSSStyleSheet()
		scrollbar.replaceSync("html { scrollbar-gutter: stable; } ::-webkit-scrollbar { width: 14px; }")
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, scrollbar]
	})()`)
	return until(async () => {
		const viewport = await evaluate<{ inner: number; client: number; scroll: number }>(`({
				inner: innerWidth,
				client: document.documentElement.clientWidth,
				scroll: document.documentElement.scrollWidth,
			})`)
		return viewport.client < viewport.inner ? viewport : undefined
	}, "the reserved vertical scrollbar gutter")
}

export const openDashboardLink = (evaluate: ChromeTab["evaluate"], href: string) =>
	until(
		() =>
			evaluate<boolean>(`[...document.querySelectorAll("a[href]")].some(link => {
				if (link.getAttribute("href") !== ${JSON.stringify(href)} || !link.getClientRects().length) return false;
				link.click(); return true;
			})`),
		href,
	)

export const goBackWithHeldRestore = async (evaluate: ChromeTab["evaluate"]) => {
	await evaluate(`(() => {
		const go = history.go.bind(history)
		history.go = (delta) => {
			if (delta === 1) {
				history.go = go
				window.releaseDraftHistoryRestore = () => go(delta)
			} else {
				go(delta)
			}
		}
		history.back()
	})()`)
	return async () => {
		await until(
			() => evaluate<boolean>("document.querySelector('dialog:modal') === null"),
			"the confirmed discard before releasing Chrome's restore",
		)
		await evaluate("window.releaseDraftHistoryRestore()")
	}
}

const openSessionDisclosure = (evaluate: ChromeTab["evaluate"], id: string, label: string) =>
	until(
		() =>
			evaluate<boolean>(`(() => {
				const details = document.getElementById(${JSON.stringify(id)})
				const summary = details?.querySelector("summary")
				if (!summary || summary.closest("[inert]") || summary.closest("fieldset:disabled")) return false
				if (!details.open) summary.click()
				return details.open
			})()`),
		label,
	)

export const openSessionOptions = (evaluate: ChromeTab["evaluate"]) =>
	openSessionDisclosure(evaluate, "session-options", "the Session options")

export const openSessionContext = (evaluate: ChromeTab["evaluate"]) =>
	openSessionDisclosure(evaluate, "session-context", "the Session resources and credentials")

interface DebugPage {
	readonly type: string
	readonly url: string
	readonly webSocketDebuggerUrl: string
}

// A failed step inside a Chrome journey says what every tab showed and was waiting on.
const withPageState = async (error: unknown, tabs: ReadonlyArray<ChromeTab>) => {
	const pages = await Promise.all(tabs.map((tab) => tab.pageState()))
	const state = pages.map((page, index) => `Tab ${index + 1}:\n${page}`).join("\n")
	if (error instanceof Error) {
		error.message += "\n" + state
		return error
	}
	return new Error(`${String(error)}\n${state}`, { cause: error })
}

export const withChrome = async <A>(
	executable: string,
	run: (
		browser: ChromeTab & {
			readonly openTab: (url: string) => Promise<ChromeTab>
			readonly waitForTab: (url: string) => Promise<ChromeTab>
		},
		version: string,
	) => Promise<A>,
	options: { readonly arguments?: ReadonlyArray<string> } = {},
): Promise<A> => {
	const directory = await mkdtemp(join(tmpdir(), "checkfu-chrome-"))
	const child = spawn(
		executable,
		[
			"--headless",
			"--disable-background-timer-throttling",
			"--disable-background-networking",
			"--window-size=1280,900",
			"--remote-debugging-port=0",
			"--user-data-dir=" + directory,
			...(process.env["CI"] === "true" && process.platform === "linux" ? ["--no-sandbox"] : []),
			...(options.arguments ?? []),
			"about:blank",
		],
		{ stdio: "ignore" },
	)
	let failed: Error | undefined
	const exited = new Promise<void>((resolve) => {
		child.once("error", (error) => {
			failed = error
			resolve()
		})
		child.once("exit", () => resolve())
	})
	const tabs: Array<ChromeTab> = []
	try {
		const port = await until(
			async () => {
				if (failed !== undefined) {
					throw failed
				}
				if (child.exitCode !== null) {
					throw new Error("Chrome exited before opening its debugger.")
				}
				const file = await readFile(join(directory, "DevToolsActivePort"), "utf8").catch(
					() => undefined,
				)
				const [number, debuggerPath] = file?.split("\n") ?? []
				const candidate = Number(number)
				return Number.isInteger(candidate) &&
					candidate > 0 &&
					candidate <= 65_535 &&
					debuggerPath?.startsWith("/devtools/browser/")
					? candidate
					: undefined
			},
			"the browser debugger",
			BROWSER_START_MS,
		)
		const debug = "http://127.0.0.1:" + port
		const inspect = <A>(path: string, label: string, ready: (body: A) => boolean, method = "GET") =>
			until(
				async () => {
					const response = await fetch(debug + path, {
						method,
						signal: AbortSignal.timeout(5000),
					}).catch(() => undefined)
					if (response?.ok !== true) {
						return undefined
					}
					const body = (await response.json()) as A
					return ready(body) ? body : undefined
				},
				label,
				BROWSER_START_MS,
			)
		const attachTab = async (page: DebugPage) => {
			const tab = await openDevtools(page.webSocketDebuggerUrl)
			tabs.push(tab)
			await tab.send("Page.enable")
			await tab.send("Network.enable")
			await tab.send("Runtime.enable")
			await tab.send("Log.enable")
			return tab
		}
		const openTab = async (url: string) =>
			attachTab(
				await inspect<DebugPage>(
					"/json/new?" + encodeURIComponent(url),
					"the browser's page",
					(entry) => entry.type === "page" && typeof entry.webSocketDebuggerUrl === "string",
					"PUT",
				),
			)
		const waitForTab = async (url: string) => {
			const find = (pages: ReadonlyArray<DebugPage>) =>
				pages.find((page) => page.type === "page" && page.url === url)
			const pages = await inspect<ReadonlyArray<DebugPage>>(
				"/json/list",
				"the linked browser tab",
				(entries) => find(entries) !== undefined,
			)
			const page = find(pages)
			if (page === undefined) {
				throw new Error("The linked browser tab could not be opened.")
			}
			return attachTab(page)
		}
		const browser = await openTab("about:blank")
		const version = await inspect<{ readonly Browser: string }>(
			"/json/version",
			"the browser's version",
			(body) => typeof body.Browser === "string",
		)
		return await run({ ...browser, openTab, waitForTab }, version.Browser).catch(
			async (error: unknown) => {
				throw await withPageState(error, tabs)
			},
		)
	} finally {
		for (const tab of tabs) {
			tab.close()
		}
		child.kill("SIGTERM")
		await Promise.race([exited, delay(2000, undefined, { ref: false })])
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL")
			await Promise.race([exited, delay(2000, undefined, { ref: false })])
		}
		await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
	}
}
