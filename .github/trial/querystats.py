# Trial, not for merge: count repeated Z3 query texts and the time they take.
import os, sys
p = os.path.join(sys.argv[1], "Prove/internal/Smt.js")
s = open(p).read()
o = """        // A solver remembers what it was told to declare, so each query gets its own.
        const answer = yield* Effect.acquireUseRelease("""
n = """        const __q = (globalThis.__q ??= (() => { const q = { all: 0, ms: 0, repeat: 0, repeatMs: 0, seen: new Map(), unknown: 0 }; const show = () => console.error(`[Q] queries=${q.all} unique=${q.seen.size} repeats=${q.repeat} totalMs=${q.ms.toFixed(0)} repeatMs=${q.repeatMs.toFixed(0)} unknown=${q.unknown}`); setInterval(show, 60000).unref(); process.on("exit", show); return q; })());
        const __t = performance.now();
        const __key = require("node:crypto").createHash("sha1").update(text).digest("base64");
        const __prev = __q.seen.get(__key);
        // A solver remembers what it was told to declare, so each query gets its own.
        const answer = yield* Effect.acquireUseRelease("""
assert s.count(o) == 1
s = s.replace(o, n)
o2 = """        }), ask, (handle) => Effect.sync(() => Z3.solver_dec_ref(context, handle)));
        return answer;"""
n2 = """        }), ask, (handle) => Effect.sync(() => Z3.solver_dec_ref(context, handle)));
        { const __d = performance.now() - __t; __q.all++; __q.ms += __d; if (answer._tag === "Unknown") __q.unknown++; if (__prev !== undefined) { __q.repeat++; __q.repeatMs += __d; if (__prev !== answer._tag) console.error(`[Q] DIFFERENT ANSWER for a repeated query: ${__prev} then ${answer._tag}`); } else __q.seen.set(__key, answer._tag); }
        return answer;"""
assert s.count(o2) == 1
s = s.replace(o2, n2)
s = 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);\n' + s
open(p, "w").write(s)
print("patched", p)
