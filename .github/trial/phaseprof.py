# Trial, not for merge: adds phase timers to the installed @alchemy.run/domain library.
import os, sys

lib = sys.argv[1]
M = 'globalThis.__m ??= (l) => { const n = Date.now(); globalThis.__t0 ??= n; console.error(`[PROF] +${((n - globalThis.__t0) / 1000).toFixed(1)}s ${l}`) };\n'

def patch(rel, subs):
    p = os.path.join(lib, rel)
    s = open(p).read()
    for o, n in subs:
        assert s.count(o) == 1, (rel, o[:90])
        s = s.replace(o, n)
    open(p, "w").write(M + s)

patch("Explore/internal/ModelSearch.js", [
    ("    for (const decision of decisions) {\n        const row = yield* Induction.decisionRow(solver, interpreter, decision);\n",
     "    globalThis.__m('search: decision rows start');\n"
     "    for (const decision of decisions) {\n        const __t = Date.now();\n"
     "        const row = yield* Induction.decisionRow(solver, interpreter, decision);\n"
     "        globalThis.__m(`decision ${decision.name} paths=${row.paths} ${Date.now() - __t}ms`);\n"),
    ("        const rows = agg.invariants.length === 0 && readers(agg).length === 0",
     "        const __ta = Date.now();\n        const rows = agg.invariants.length === 0 && readers(agg).length === 0"),
    ("        ownRows.set(agg, rows);\n",
     "        ownRows.set(agg, rows);\n"
     "        globalThis.__m(`aggregate ${agg.name} rows=${rows.length} paths=${rows.reduce((n, r) => n + (r.paths ?? 0), 0)} ${Date.now() - __ta}ms`);\n"),
    ("    const suggested = new Map();\n", "    globalThis.__m('suggest start');\n    const suggested = new Map();\n"),
    ("    const relationRows = located", "    globalThis.__m('relations start');\n    const relationRows = located"),
    ("    const provedRelations = new Set(", "    globalThis.__m('relations done');\n    const provedRelations = new Set("),
    ("        let open = [nothing];\n",
     "        globalThis.__m(`pass start (skipped=${[...skipped].join(',')})`);\n        let open = [nothing];\n"),
    ("            if (!truncated)\n                complete++;\n",
     "            if (!truncated)\n                complete++;\n"
     "            globalThis.__m(`level ${complete} done: sequences=${sequences} next=${longer.length}`);\n"),
    ("        const random = mulberry(options.walks.seed);\n",
     "        globalThis.__m(`walks start: sequences=${sequences}`);\n        const random = mulberry(options.walks.seed);\n"),
    ("        /** What the model says can happen that is already so",
     "        globalThis.__m(`walks done: ${walks.count} walks, ${walks.commands} commands, sequences=${sequences}`);\n"
     "        /** What the model says can happen that is already so"),
])
patch("Verify.js", [
    ("        const explored = yield* Explore.report(model, {",
     "        globalThis.__m('verify: explore start');\n        const explored = yield* Explore.report(model, {"),
    ("        const runs = [];\n        let unrun = 0;\n",
     "        globalThis.__m('verify: explore done');\n        const runs = [];\n        let unrun = 0;\n"),
    ("        const proofs = yield* proofsOf(model, source, reading);\n",
     "        globalThis.__m('verify: proofsOf start');\n        const proofs = yield* proofsOf(model, source, reading);\n"
     "        globalThis.__m('verify: proofsOf done');\n"),
    ("        const changes = changesOf(model, proofs, histories);\n",
     "        globalThis.__m('verify: histories done; locking start');\n        const changes = changesOf(model, proofs, histories);\n"),
])
patch("Explore.js", [
    ("    const found = yield* ModelSearch.search(",
     "    globalThis.__m('explore: located; search start');\n    const found = yield* ModelSearch.search("),
])
print("patched", lib)
