import { expect, it } from "vitest"
import { importDockerfile } from "../src/Workspace/DockerfileImport.ts"

const configOf = (run: string) => importDockerfile(`FROM python:3.12\nRUN ${run}\n`).config

it("keeps an install whose option takes a value as a setup step, never reading the value as a package", () => {
	for (const run of [
		"pip install -r requirements.txt",
		"pip install -c constraints.txt flask",
		"pip3 install --requirement requirements.txt",
		"python -m pip install -t /opt/lib flask",
		"pip install --extra-index-url https://example.test/simple flask",
		"apt-get install -y -t bookworm-backports git",
		"apt-get install -o Dpkg::Options::=--force-confnew git",
		"npm install -g --prefix /opt/npm typescript@5.4.0",
	]) {
		const config = configOf(run)
		expect(config.packages, run).toBeUndefined()
		expect(config.setup?.steps, run).toEqual([{ command: run }])
	}
})

it("still maps installs whose options take no value", () => {
	expect(configOf("pip install --no-cache-dir -U flask").packages).toEqual({ pip: ["flask"] })
	expect(configOf("apt-get install -y --no-install-recommends git").packages).toEqual({
		apt: ["git"],
	})
	expect(configOf("npm i -g --no-fund typescript@5.4.0").packages).toEqual({
		npm: ["typescript@5.4.0"],
	})
})
