import { spawnSync } from "node:child_process"
import { materializeEnvironmentConfig } from "@checkfu/sdk/EnvironmentDefaults"
import { expect, it } from "vitest"
import { importDockerfile } from "../src/Workspace/DockerfileImport.ts"
import { AGENT_PACKAGE_ENV, machineSetupOf } from "../src/Workspace/MachineSetup.ts"

const configOf = (run: string) => importDockerfile(`FROM python:3.12\nRUN ${run}\n`).config

it("keeps an install whose option takes a value as a setup step, never reading the value as a package", () => {
	for (const run of [
		"pip install -r requirements.txt",
		"pip install -c constraints.txt flask",
		"pip3 install --requirement requirements.txt",
		"python -m pip install -t /opt/lib flask",
		"pip install --extra-index-url https://example.test/simple flask",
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

it("gives a variable the value of the ones it uses, and a PATH that keeps the machine's own", () => {
	const { config, unmapped } = importDockerfile(
		[
			"FROM python:3.12",
			"ENV APP_HOME=/home/agent/app PORT=80",
			"ENV PATH=\"${APP_HOME}/bin:$PATH\" NOTE='$PORT' PRICE=\\$5",
			"ENV DATA=$UNSET/data",
			"WORKDIR $APP_HOME",
			"RUN echo $PORT",
		].join("\n"),
	)
	expect(config.env).toEqual({
		APP_HOME: "/home/agent/app",
		PORT: "80",
		PATH: `/home/agent/app/bin:${AGENT_PACKAGE_ENV.PATH}`,
		NOTE: "$PORT",
		PRICE: "$5",
	})
	expect(config.setup?.steps).toEqual([
		{ command: "mkdir -p /home/agent/app" },
		{ command: "echo $PORT", cwd: "/home/agent/app" },
	])
	expect(unmapped.map(({ line }) => line)).toEqual([4])
})

it("reports the lines that only root could run", () => {
	const { config, unmapped } = importDockerfile(
		[
			"FROM debian:12",
			"WORKDIR /app",
			"COPY start.sh /usr/local/bin/",
			"RUN node --version",
			"RUN apt-get update && apt-get install -y git",
			"RUN apt-get install -y -t bookworm-backports jq",
			"RUN curl -fsSL https://example.test/setup | bash && DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs",
		].join("\n"),
		{ "start.sh": "true" },
	)
	expect(config).toEqual({
		type: "cloud",
		packages: { apt: ["git"] },
		setup: { steps: [{ command: "node --version" }] },
	})
	expect(unmapped.map(({ line }) => line)).toEqual([2, 3, 6, 7])
	expect(unmapped[0]?.reason).toContain("cannot make /app")
})

it("imports the first stage alone and reports every line of the later ones", () => {
	const { base_image, config, unmapped } = importDockerfile(
		[
			"FROM node:22 AS build",
			"ENV STAGE=build",
			"RUN npm run build",
			"FROM debian:12",
			"ENV STAGE=run",
			"WORKDIR /workspace/run",
			"RUN apt-get install -y git",
			"COPY start.sh /workspace/start.sh",
			"RUN ./start.sh",
		].join("\n"),
		{ "start.sh": "true" },
	)
	expect(base_image).toBe("node:22")
	expect(config).toEqual({
		type: "cloud",
		env: { STAGE: "build" },
		setup: { steps: [{ command: "npm run build" }] },
	})
	expect(unmapped.map(({ line }) => line)).toEqual([4, 5, 6, 7, 8, 9])
})

it("copies a file into the directory when the destination names one", () => {
	for (const destination of [".", "./", "/workspace/app", "/workspace/app/"]) {
		const { config } = importDockerfile(
			`FROM node:22\nWORKDIR /workspace/app\nCOPY package.json ${destination}\n`,
			{ "package.json": "{}" },
		)
		expect(config.files, destination).toEqual([
			{ path: "/workspace/app/package.json", content: "{}" },
		])
	}
})

it("runs each command with the variables in effect at that point in the Dockerfile", () => {
	const { config, unmapped } = importDockerfile(
		[
			"FROM debian",
			"ENV MODE=build SAME=always",
			'RUN echo "$MODE"',
			"ENV MODE=test",
			'RUN ["bash", "-c", "echo $MODE"]',
			"ENV MODE=run",
			'RUN echo "$MODE"',
		].join("\n"),
	)
	const plan = machineSetupOf(materializeEnvironmentConfig(config))
	if (plan?.script === undefined) {
		throw new Error("Expected a setup script")
	}
	const result = spawnSync("bash", ["-c", plan.script], {
		encoding: "utf8",
		env: { PATH: "/bin:/usr/bin", ...plan.env },
	})
	expect(result.status, result.stderr).toBe(0)
	expect(result.stdout).toBe("build\ntest\nrun\n")
	expect(unmapped).toEqual([])
	expect(config.env).toEqual({ MODE: "run", SAME: "always" })
	expect(config.setup?.steps?.map((s) => s.env)).toEqual([
		{ MODE: "build" },
		{ MODE: "test" },
		undefined,
	])
})

it("reports the whole ENV when a new variable or earlier package install prevents preserving order", () => {
	for (const command of ["npm i -g typescript", "pip install flask", "echo ready"]) {
		const { config, unmapped } = importDockerfile(
			`FROM debian\nENV MODE=build\nRUN ${command}\nENV MODE=build\nENV MODE=run${command === "echo ready" ? " LATE=one" : ""}`,
		)
		expect(config.env).toEqual({ MODE: "build" })
		expect(unmapped).toEqual([{ line: 5, instruction: "ENV", reason: expect.any(String) }])
	}
})
