#!/bin/bash
# usage: trial.sh <label> <background command>
set -u
label=$1; shift
( sleep 2; for i in 1 2 3; do eval "$1"; done ) & p=$!
title=$(timeout 120 google-chrome --headless --no-sandbox --disable-gpu --log-net-log=/tmp/n.json --dump-dom http://127.0.0.1:8000/ 2>/dev/null | grep -o '<title>[^<]*</title>')
wait $p
ev=$(python3 -c "
import json,collections;d=json.load(open('/tmp/n.json'));t={v:k for k,v in d['constants']['logEventTypes'].items()}
c=collections.Counter(t[e['type']] for e in d['events'] if t[e['type']] in ('NETWORK_IP_ADDRESSES_CHANGED','NETWORK_CHANGED','NETWORK_CONNECTIVITY_CHANGED','DNS_CONFIG_CHANGED'))
errs=collections.Counter((e.get('params') or {}).get('net_error') for e in d['events'] if (e.get('params') or {}).get('net_error'))
print(dict(c), 'errors', dict(errs))")
echo "$label: $title $ev"
