import sys
p=sys.argv[1]; s=open(p).read()
def sub(o,n):
    global s; assert s.count(o)==1,o[:70]; s=s.replace(o,n)
sub('''        for (const check of taken.checks) {
            const verdict = Result.isFailure(check.condition)
                ? notRead(check.condition.failure)
                : yield* Check.checkDecision(solver, impl.cls, sorted, check.kept, run, taken.step, check.condition.success);''','''        for (const check of taken.checks) {
            const __t = Date.now();
            const verdict = Result.isFailure(check.condition)
                ? notRead(check.condition.failure)
                : yield* Check.checkDecision(solver, impl.cls, sorted, check.kept, run, taken.step, check.condition.success);
            const __p = (globalThis.__prof ??= new Map()); const __e = __p.get(check.name) ?? [0, 0]; __p.set(check.name, [__e[0] + Date.now() - __t, __e[1] + 1]);''')
sub('''        const fitting = yield* Check.checkDecision(solver, impl.cls, sorted, Check.schemas, run, taken.step, taken.fits);''','''        const __tf = Date.now();
        const fitting = yield* Check.checkDecision(solver, impl.cls, sorted, Check.schemas, run, taken.step, taken.fits);
        { const __p = (globalThis.__prof ??= new Map()); const __e = __p.get("<schemas>") ?? [0, 0]; __p.set("<schemas>", [__e[0] + Date.now() - __tf, __e[1] + 1]); }''')
sub('''        prefix = Value.nextPrefix(run.taken);''','''        prefix = Value.nextPrefix(run.taken);
        globalThis.__pathT ??= Date.now();''')
sub('''    const row = {
        command: tag,
        paths,''','''    if (globalThis.__prof) { const total = Date.now() - globalThis.__pathT; let checks = 0; for (const [, [ms]] of globalThis.__prof) checks += ms; console.error(`[CHECKS] ${tag} paths=${paths} total=${total}ms in-checks=${checks}ms`); for (const [k, [ms, n]] of [...globalThis.__prof].sort((a, b) => b[1][0] - a[1][0]).slice(0, 14)) console.error(`[CHECKS]   ${ms}ms x${n} ${k}`); globalThis.__prof = undefined; globalThis.__pathT = undefined; }
    const row = {
        command: tag,
        paths,''')
open(p,'w').write(s)
