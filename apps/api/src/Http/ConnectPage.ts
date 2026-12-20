import type { connectService } from "../Connection/Catalog.ts"

type Service = NonNullable<ReturnType<typeof connectService>>

export const CONNECT_PAGE_STYLE =
	"body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem}label{display:block;margin:1rem 0}input,select,button{display:block;width:100%;box-sizing:border-box;font:inherit;padding:.5rem;margin-top:.25rem}small{color:#555}.error{color:#b00020}"

const escapeHtml = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;")

const page = (title: string, body: string) => (back: string | null) =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${CONNECT_PAGE_STYLE}</style></head><body><h1>${escapeHtml(title)}</h1>${body}${back === null ? "" : `<p><a href="${escapeHtml(back)}">Back to the app</a></p>`}</body></html>`

export const messagePage = (title: string, text: string) =>
	page(title, `<p>${escapeHtml(text)}</p>`)

export const servicesPage = (services: ReadonlyArray<Pick<Service, "id" | "name">>) =>
	page(
		"Connect a service",
		`<ul>${services
			.map(
				({ id, name }) =>
					`<li><a href="?service=${escapeHtml(encodeURIComponent(id))}">${escapeHtml(name)}</a></li>`,
			)
			.join("")}</ul>`,
	)

const field = (label: string, control: string, help?: string) =>
	`<label>${escapeHtml(label)}${control}${help === undefined ? "" : `<small>${escapeHtml(help)}</small>`}</label>`

const options = (
	choices: ReadonlyArray<{ readonly value: string; readonly label: string }>,
	chosen: string,
) =>
	choices
		.map(
			({ value, label }) =>
				`<option value="${escapeHtml(value)}"${value === chosen ? " selected" : ""}>${escapeHtml(label)}</option>`,
		)
		.join("")

const signInForm = (service: Service) =>
	`<form method="post"><input type="hidden" name="service" value="${escapeHtml(service.id)}"><input type="hidden" name="intent" value="sign_in"><button>Sign in with ${escapeHtml(service.name)}</button></form>`

export const formPage = (
	service: Service,
	values: Readonly<Record<string, string>>,
	error?: string,
	signIn = false,
) => {
	const settings = service.settings.map((item) => {
		const name = escapeHtml(`setting.${item.id}`)
		const value = values[item.id] ?? item.default ?? ""
		return field(
			item.label,
			item.choices === undefined
				? `<input name="${name}" value="${escapeHtml(value)}" placeholder="${escapeHtml(item.placeholder ?? "")}" maxlength="512">`
				: `<select name="${name}">${options(item.choices, value)}</select>`,
			item.help,
		)
	})
	const heading = [
		error === undefined ? "" : `<p class="error" role="alert">${escapeHtml(error)}</p>`,
		signIn ? signInForm(service) : "",
	]
	if (service.credentials.length === 0) {
		return page(`Connect ${service.name}`, heading.join(""))
	}
	const single = service.credentials.length === 1 ? service.credentials[0] : undefined
	const kind =
		single === undefined
			? field(
					"Key type",
					`<select name="credential">${options(
						service.credentials.map(({ id, label }) => ({ value: id, label })),
						"",
					)}</select>`,
				)
			: `<input type="hidden" name="credential" value="${escapeHtml(single.id)}">`
	return page(
		`Connect ${service.name}`,
		[
			...heading,
			signIn ? "<p>Or connect with a key.</p>" : "",
			`<form method="post"><input type="hidden" name="service" value="${escapeHtml(service.id)}">`,
			...settings,
			kind,
			field(
				single?.label ?? "Key",
				'<input type="password" name="token" autocomplete="off" required>',
			),
			"<button>Connect</button></form>",
		].join(""),
	)
}
