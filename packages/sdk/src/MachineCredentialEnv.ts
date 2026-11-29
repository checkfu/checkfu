export const MAX_MACHINE_CREDENTIAL_ENV_LENGTH = 64

export const MACHINE_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/u

const RESERVED_MACHINE_ENV = new Set([
	"PATH",
	"HOME",
	"USER",
	"SHELL",
	"PWD",
	"IFS",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"REQUESTS_CA_BUNDLE",
	"CURL_CA_BUNDLE",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"BASH_ENV",
	"ENV",
])

const RESERVED_MACHINE_ENV_PREFIXES = ["LD_", "GIT_", "BASH_FUNC_"]

export const isReservedMachineEnv = (name: string): boolean =>
	RESERVED_MACHINE_ENV.has(name) ||
	RESERVED_MACHINE_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
