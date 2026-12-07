export const AUTOMATION_DEFAULTS_HEADER = "x-checkfu-automation-defaults"

export const automationListSupportsOptionalDefaults = (method: string, url: string): boolean =>
	method === "GET" &&
	/\/v1\/(?:automations(?:\/[^/]+\/runs)?|automation_runs)$/u.test(url.split("?")[0] ?? "")
