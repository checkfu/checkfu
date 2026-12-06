import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll } from "vitest"

interface LowLevel {
	solver_from_string: (context: number, solver: number, text: string) => void
	solver_check: (context: number, solver: number) => Promise<number>
	solver_get_model: (context: number, solver: number) => number
	model_inc_ref: (context: number, model: number) => void
	model_dec_ref: (context: number, model: number) => void
	model_to_string: (context: number, model: number) => string
	solver_dec_ref: (context: number, solver: number) => void
}

interface Z3Module {
	init: (...args: Array<unknown>) => Promise<{ readonly Z3: LowLevel }>
}

type Answer = { readonly unsat: true } | { readonly unsat: false; readonly printed: string }

const UNSAT = -1
const SAT = 1

// A Z3 answer depends only on the query text, so answers carry over between proof runs. CI
// restores the previous run's answers into this directory and saves the ones this run used, so
// a change re-solves only the queries it changed. An unknown answer is never kept, because a
// timeout can end differently.
const directory = fileURLToPath(new URL("../.z3-answers", import.meta.url))

const load = (): Map<string, Answer> => {
	const answers = new Map<string, Answer>()
	let names: Array<string>
	try {
		names = readdirSync(directory).filter((name) => name.endsWith(".json"))
	} catch {
		return answers
	}
	for (const name of names) {
		const saved: unknown = JSON.parse(readFileSync(join(directory, name), "utf8"))
		if (typeof saved !== "object" || saved === null) {
			continue
		}
		for (const [key, answer] of Object.entries(saved)) {
			if (answer === true) {
				answers.set(key, { unsat: true })
			} else if (typeof answer === "string") {
				answers.set(key, { unsat: false, printed: answer })
			}
		}
	}
	return answers
}

interface Answers {
	readonly saved: Map<string, Answer>
	readonly used: Map<string, Answer>
	readonly counts: { reused: number; solved: number; solvingMs: number }
	readonly file: string
}

const save = ({ used, counts, file }: Answers) => {
	if (used.size === 0) {
		return
	}
	mkdirSync(join(directory, "next"), { recursive: true })
	const out = Object.fromEntries(
		[...used].map(([key, answer]) => [key, answer.unsat ? true : answer.printed]),
	)
	writeFileSync(file, JSON.stringify(out))
	process.stderr.write(
		`z3-answers: ${counts.reused} reused, ${counts.solved} solved in ${Math.round(counts.solvingMs / 1000)}s\n`,
	)
}

const remember = (Z3: LowLevel, { saved, used, counts }: Answers) => {
	const real = { ...Z3 }
	const asked = new Map<number, string>()
	const modelOf = new Map<number, string>()
	const replayed = new Map<number, string>()
	let next = -1
	const answerOf = (solver: number) => {
		const key = asked.get(solver)
		if (key === undefined) {
			return undefined
		}
		const answer = used.get(key) ?? saved.get(key)
		if (answer !== undefined) {
			used.set(key, answer)
		}
		return answer
	}
	Z3.solver_from_string = (context, solver, text) => {
		asked.set(solver, createHash("sha256").update(text).digest("base64"))
		real.solver_from_string(context, solver, text)
	}
	Z3.solver_check = async (context, solver) => {
		const known = answerOf(solver)
		if (known !== undefined) {
			counts.reused++
			return known.unsat ? UNSAT : SAT
		}
		const started = performance.now()
		const verdict = await real.solver_check(context, solver)
		counts.solvingMs += performance.now() - started
		counts.solved++
		const key = asked.get(solver)
		if (key !== undefined && Number(verdict) === UNSAT) {
			used.set(key, { unsat: true })
		} else if (key !== undefined && Number(verdict) === SAT) {
			// Most sat answers are never asked for a model, so the model is printed now to keep them.
			const model = real.solver_get_model(context, solver)
			real.model_inc_ref(context, model)
			used.set(key, { unsat: false, printed: real.model_to_string(context, model) })
			real.model_dec_ref(context, model)
		}
		return verdict
	}
	Z3.solver_get_model = (context, solver) => {
		const known = answerOf(solver)
		if (known !== undefined && !known.unsat) {
			const model = next--
			replayed.set(model, known.printed)
			return model
		}
		const model = real.solver_get_model(context, solver)
		const key = asked.get(solver)
		if (key !== undefined) {
			modelOf.set(model, key)
		}
		return model
	}
	Z3.model_inc_ref = (context, model) => {
		if (model >= 0) {
			real.model_inc_ref(context, model)
		}
	}
	Z3.model_dec_ref = (context, model) => {
		if (model < 0) {
			replayed.delete(model)
			return
		}
		modelOf.delete(model)
		real.model_dec_ref(context, model)
	}
	Z3.model_to_string = (context, model) => {
		const kept = replayed.get(model)
		if (kept !== undefined) {
			return kept
		}
		const printed = real.model_to_string(context, model)
		const key = modelOf.get(model)
		if (key !== undefined) {
			used.set(key, { unsat: false, printed })
		}
		return printed
	}
	Z3.solver_dec_ref = (context, solver) => {
		asked.delete(solver)
		real.solver_dec_ref(context, solver)
	}
}

const isZ3Module = (loaded: unknown): loaded is Z3Module =>
	typeof loaded === "object" &&
	loaded !== null &&
	"init" in loaded &&
	typeof loaded.init === "function"

const library = createRequire(import.meta.url).resolve("@alchemy.run/domain/package.json")
const loaded: unknown = createRequire(library)("z3-solver")
if (!isZ3Module(loaded)) {
	throw new Error("z3-solver no longer exports init")
}
// Vitest can run this file again for each test file in one worker, where z3-solver stays loaded,
// so the answers live on the module and init is wrapped once.
const shared = Symbol.for("checkfu.z3-answers")
const answersOf = (module: Z3Module & { [shared]?: Answers }): Answers => {
	const existing = module[shared]
	if (existing !== undefined) {
		return existing
	}
	const answers: Answers = {
		saved: load(),
		used: new Map(),
		counts: { reused: 0, solved: 0, solvingMs: 0 },
		file: join(directory, "next", `${randomUUID()}.json`),
	}
	const init = module.init
	module.init = async (...args) => {
		const started = await init(...args)
		remember(started.Z3, answers)
		return started
	}
	Object.defineProperty(module, shared, { value: answers })
	return answers
}

const answers = answersOf(loaded)
// Workers can be stopped without an exit event, so the answers are written after each test file.
afterAll(() => save(answers))
