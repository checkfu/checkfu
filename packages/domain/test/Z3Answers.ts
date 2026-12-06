import { createHash } from "node:crypto"
import { createRequire } from "node:module"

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

// A proof asks the same question many times. Z3 keeps one answer per query text for the life of a
// solver. An unknown answer is never kept, since a timeout can end differently. A kept model gets a
// negative handle, which no Z3 pointer has.
const remember = (Z3: LowLevel) => {
	const real = { ...Z3 }
	const answers = new Map<string, Answer>()
	const asked = new Map<number, string>()
	const modelOf = new Map<number, string>()
	const replayed = new Map<number, string>()
	let next = -1
	const answerOf = (solver: number) => {
		const key = asked.get(solver)
		return key === undefined ? undefined : answers.get(key)
	}
	Z3.solver_from_string = (context, solver, text) => {
		asked.set(solver, createHash("sha256").update(text).digest("base64"))
		real.solver_from_string(context, solver, text)
	}
	Z3.solver_check = async (context, solver) => {
		const known = answerOf(solver)
		if (known !== undefined) {
			return known.unsat ? UNSAT : SAT
		}
		const verdict = await real.solver_check(context, solver)
		const key = asked.get(solver)
		if (key !== undefined && Number(verdict) === UNSAT) {
			answers.set(key, { unsat: true })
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
			answers.set(key, { unsat: false, printed })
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
const init = loaded.init
loaded.init = async (...args) => {
	const started = await init(...args)
	remember(started.Z3)
	return started
}
