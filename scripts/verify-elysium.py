"""Verify the yutori contracts the admin page deployed on Elysium mainnet.

Finds each creation tx from the admin wallet, matches its bytecode to the local
Hardhat build, takes the constructor args from the tail, and submits the exact
standard-JSON input to the explorer's Etherscan-style API.

Usage: python scripts/verify-elysium.py <deployer address> [--submit]   (without --submit it only matches)
"""
import glob
import json
import sys
import time
import urllib.parse
import urllib.request

API = "https://elysium.kinetiq.xyz/explorer/api"
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
if not ARGS:
    sys.exit("usage: verify-elysium.py <deployer address> [--submit]")
DEPLOYER = ARGS[0]
NAMES = ["YutoriVault", "YutoriFuel", "YutoriFlywheel", "YutoriRewardStream", "YutoriCoverGuard", "YutoriTimelock", "YutoriOwner"]
SUBMIT = "--submit" in sys.argv


def get(params):
    req = urllib.request.Request(API + "?" + urllib.parse.urlencode(params), headers={"user-agent": "yutori-verify"})
    return json.load(urllib.request.urlopen(req, timeout=30))


def post(fields):
    data = urllib.parse.urlencode(fields).encode()
    req = urllib.request.Request(API, data=data, headers={"user-agent": "yutori-verify", "content-type": "application/x-www-form-urlencoded"})
    return json.load(urllib.request.urlopen(req, timeout=120))


# The build: for every contract name, its bytecode and the standard-JSON input that produced it.
builds = {}
for out in glob.glob("contracts/artifacts/build-info/*.output.json"):
    inp = json.load(open(out.replace(".output.json", ".json"), encoding="utf-8"))
    res = json.load(open(out, encoding="utf-8"))["output"]
    for src, cs in res.get("contracts", {}).items():
        for name, c in cs.items():
            if name in NAMES:
                builds.setdefault(name, []).append((src, c["evm"]["bytecode"]["object"], inp))

txs = get({"module": "account", "action": "txlist", "address": DEPLOYER, "sort": "asc"})["result"]
creations = [t for t in txs if not t["to"] and t.get("contractAddress")]
print(f"{len(creations)} contract creations from the deployer")

jobs = []
for t in creations:
    data = t["input"][2:].lower()
    hit = None
    for name, variants in builds.items():
        for src, code, inp in variants:
            if code and data.startswith(code.lower()):
                hit = (name, src, code, inp)
    if not hit:
        print(f"  {t['contractAddress']}: no local build matches (skipped)")
        continue
    name, src, code, inp = hit
    args = data[len(code):]
    print(f"  {t['contractAddress']}: {name} ({src}), {len(args) // 64} constructor words")
    jobs.append((t["contractAddress"], name, src, args, inp))

if not SUBMIT:
    sys.exit(0)

for addr, name, src, args, inp in jobs:
    already = get({"module": "contract", "action": "getsourcecode", "address": addr})["result"][0]
    if already.get("SourceCode"):
        print(f"{name} {addr}: already verified")
        continue
    r = post({
        "module": "contract",
        "action": "verifysourcecode",
        "contractaddress": addr,
        "sourceCode": json.dumps(inp["input"]),
        "codeformat": "solidity-standard-json-input",
        "contractname": f"{src}:{name}",
        "compilerversion": "v" + inp["solcLongVersion"],
        "constructorArguements": args,
    })
    print(f"{name} {addr}: submit -> {r}")
    guid = r.get("result")
    if r.get("status") != "1":
        continue
    for _ in range(20):
        time.sleep(5)
        s = get({"module": "contract", "action": "checkverifystatus", "guid": guid})
        print(f"   status: {s.get('result')}")
        if "Pending" not in str(s.get("result")):
            break
