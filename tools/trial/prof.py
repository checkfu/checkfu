import sys
f,ind=sys.argv[1],sys.argv[2]
def sub(s,o,n):
    assert s.count(o)==1,o[:80]; return s.replace(o,n)
s=open(f).read()
s=sub(s,'''    for (const decision of decisions) {
        const row = yield* Induction.decisionRow(solver, interpreter, decision);''','''    const T0 = Date.now();
    for (const decision of decisions) {
        const t = Date.now();
        const row = yield* Induction.decisionRow(solver, interpreter, decision);
        console.error(`[PROF] decision ${decision.name} ${Date.now() - t}ms paths=${row.paths}`);''')
s=sub(s,'''            : yield* Induction.rows(solver, interpreter, agg.cls, agg.definition);''','''            : yield* Effect.flatMap(Effect.sync(() => Date.now()), (t) => Effect.tap(Induction.rows(solver, interpreter, agg.cls, agg.definition), (rows) => Effect.sync(() => console.error(`[PROF] aggregate ${agg.name} ${Date.now() - t}ms paths=${rows.map((r) => r.paths ?? "?").join("+")}`))));''')
s=sub(s,'''    const relationRows = located.rules.relations.length > 0 && located.rules.definition''','''    const TR = Date.now();
    const relationRows = located.rules.relations.length > 0 && located.rules.definition''')
s=sub(s,'''    const provedRelations = new Set(relationRows.flatMap((row) => {''','''    console.error(`[PROF] relations ${Date.now() - TR}ms; all proofs ${Date.now() - T0}ms`); globalThis.__T = Date.now();
    const provedRelations = new Set(relationRows.flatMap((row) => {''')
s=sub(s,'''        // Past the sequences every one of which was run: walks, each a command picked at''','''        console.error(`[PROF] bfs ${Date.now() - globalThis.__T}ms`); globalThis.__T = Date.now();
        // Past the sequences every one of which was run: walks, each a command picked at''')
s=sub(s,'''        /** What the model says can happen that is already so of a model with nothing in it. */''','''        console.error(`[PROF] walks ${Date.now() - globalThis.__T}ms`); globalThis.__T = Date.now();
        /** What the model says can happen that is already so of a model with nothing in it. */''')
open(f,'w').write(s)
