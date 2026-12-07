const logFactorial = (() => {
	const cache = [0]
	return (n: number) => {
		for (let k = cache.length; k <= n; k++) {
			cache.push((cache[k - 1] ?? 0) + Math.log(k))
		}
		return cache[n] ?? 0
	}
})()

const hypergeometric = (a: number, b: number, c: number, d: number) =>
	Math.exp(
		logFactorial(a + b) +
			logFactorial(c + d) +
			logFactorial(a + c) +
			logFactorial(b + d) -
			logFactorial(a) -
			logFactorial(b) -
			logFactorial(c) -
			logFactorial(d) -
			logFactorial(a + b + c + d),
	)

export type Side = { readonly passed: number; readonly runs: number }

export const dropProbability = (base: Side, head: Side): number => {
	const rows = base.runs + head.runs
	const passes = base.passed + head.passed
	let p = 0
	for (let headPassed = 0; headPassed <= Math.min(head.passed, passes); headPassed++) {
		const basePassed = passes - headPassed
		if (basePassed > base.runs || head.runs - headPassed < 0) {
			continue
		}
		p += hypergeometric(basePassed, base.runs - basePassed, headPassed, head.runs - headPassed)
	}
	return rows === 0 ? 1 : Math.min(1, p)
}

export const dropped = (base: Side, head: Side, alpha = 0.05) =>
	head.passed / Math.max(1, head.runs) < base.passed / Math.max(1, base.runs) &&
	dropProbability(base, head) < alpha
