# Trial, not for merge: summarize V8 .cpuprofile files by self time.
import json, sys, os, collections
for path in sys.argv[1:]:
    p = json.load(open(path))
    nodes = {n["id"]: n for n in p["nodes"]}
    deltas = p.get("timeDeltas", [])
    samples = p.get("samples", [])
    self_us = collections.Counter()
    for sid, d in zip(samples, deltas):
        self_us[sid] += d
    total = sum(self_us.values()) or 1
    if total < 60e6:
        continue
    by_fn, by_file = collections.Counter(), collections.Counter()
    parent = {}
    for n in p["nodes"]:
        for c in n.get("children", []):
            parent[c] = n["id"]
    def label(n):
        cf = n["callFrame"]
        url = cf["url"].split("node_modules/")[-1].split("/lib/")[-1]
        return f'{cf["functionName"] or "(anon)"} {url}:{cf["lineNumber"] + 1}'
    for nid, us in self_us.items():
        n = nodes[nid]
        by_fn[label(n)] += us
        by_file[n["callFrame"]["url"].split("node_modules/")[-1].split("/lib/")[-1] or n["callFrame"]["functionName"]] += us
    # inclusive time for functions in the library
    incl = collections.Counter()
    for nid, us in self_us.items():
        seen = set(); cur = nid
        while cur is not None:
            l = label(nodes[cur])
            if l not in seen:
                incl[l] += us; seen.add(l)
            cur = parent.get(cur)
    print(f"== {os.path.basename(path)} total {total/1e6:.0f}s")
    print("-- self time by file")
    for k, v in by_file.most_common(25): print(f"{v/total*100:5.1f}% {v/1e6:7.1f}s {k}")
    print("-- self time by function")
    for k, v in by_fn.most_common(45): print(f"{v/total*100:5.1f}% {v/1e6:7.1f}s {k}")
    print("-- inclusive time (library and z3)")
    for k, v in incl.most_common(400):
        if ("domain" in k or "z3" in k or "Explore" in k or "Prove" in k) and v/total > 0.01:
            print(f"{v/total*100:5.1f}% {v/1e6:7.1f}s {k}")
