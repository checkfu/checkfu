import type { openDevtools } from "./Chrome.ts"
import { until } from "./Chrome.ts"

type Tab = Awaited<ReturnType<typeof openDevtools>>

export const connectionControls = ({ send, evaluate }: Tab) => {
	const click = (name: string, tag = "button") =>
		until(
			() =>
				evaluate<boolean>(`[...document.querySelectorAll(${JSON.stringify(tag)})].some(node => {
			if (node.matches(':disabled') || node.closest('[inert]') || !node.getClientRects().length || (node.getAttribute('aria-label') ?? node.textContent.trim()) !== ${JSON.stringify(name)}) return false;
			node.click(); return true;
		})`),
			name,
		)
	const fill = async (selector: string, value: string) => {
		await until(
			() =>
				evaluate<boolean>(`(() => {
			const field = document.querySelector(${JSON.stringify(selector)});
			if (!field || field.matches(':disabled') || field.closest('[inert]')) return false;
			field.focus(); field.select(); return true;
		})()`),
			selector,
		)
		await send("Input.insertText", { text: value })
	}
	const choose = (suffix: string, value: string) =>
		until(
			() =>
				evaluate<boolean>(`(() => {
		const select = document.querySelector(${JSON.stringify(`select[id$="${suffix}"]`)});
		const value = ${JSON.stringify(value)};
		if (!select || select.matches(':disabled') || select.closest('[inert]') || ![...select.options].some(option => option.value === value && !option.disabled)) return false;
		select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); return true;
	})()`),
			"choose " + suffix,
		)
	const text = (value: string) =>
		until(
			() =>
				evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(value)}) === true`),
			value,
			35_000,
		)
	const link = (name: string) =>
		until(
			() =>
				evaluate<string | undefined>(`[...document.querySelectorAll('a')].find(a =>
				a.textContent.trim() === ${JSON.stringify(name)})?.href`),
			name,
		)
	// The editor closes once the save is answered, so one read of the API then finds what was saved.
	const saveWorkflow = async () => {
		await click("Save workflow")
		await until(
			() =>
				evaluate<boolean>(
					`[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Edit workflow')`,
				),
			"the workflow editor closing after the save",
		)
	}
	return { click, fill, choose, text, link, saveWorkflow }
}
