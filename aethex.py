"""Manage the SwiftDrop voice agent. Standard library only.

  voices               list Nigerian English voices
  setup [--dry-run]    create or update the agent and its tools
  webhook-secret       create the webhook signing secret (replaces any existing one)
  check-sheet          test the Google Sheet and relay connections
  prep RIDER_ID        load a rider into the agent, ready for a browser call
  results [N]          save the last N transcripts to results/ (default 5)
"""
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).parent
API = "https://api.aethexai.com/api/v1"
ID_FILE = ROOT / "agent_id.txt"


def load_env():
    path = ROOT / ".env"
    if not path.exists():
        sys.exit("Missing .env. Copy .env.example to .env and fill it in.")
    pairs = (l.split("=", 1) for l in path.read_text().splitlines() if "=" in l and not l.startswith("#"))
    return {k.strip(): v.strip() for k, v in pairs}


def need(env, name):
    return env.get(name) or sys.exit(f"{name} is empty in .env")


def request(method, url, body=None, headers=None):
    data = None if body is None else json.dumps(body).encode()
    head = {"Content-Type": "application/json", "User-Agent": "python-client/1.0", **(headers or {})}
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data, head, method=method), timeout=30) as r:
            text = r.read().decode()
    except urllib.error.HTTPError as e:
        # The URL is left out because sheet URLs contain the secret key.
        sys.exit(f"{method} failed with HTTP {e.code}: {e.read().decode()[:800]}")
    try:
        return json.loads(text) if text else {}
    except ValueError:
        sys.exit(f"Expected JSON but got: {text[:300]}")


def api(env, method, path, body=None):
    return request(method, API + path, body, {"X-API-Key": need(env, "AETHEX_API_KEY")})


def items(result):
    """Lists may come back bare or wrapped, e.g. {"items": [...]}."""
    if isinstance(result, list):
        return result
    return next((v for v in result.values() if isinstance(v, list)), [])


def sheet_url(env, action, base="SHEET_URL"):
    query = urllib.parse.urlencode({"action": action, "key": need(env, "SHEET_KEY")})
    return need(env, base) + "?" + query


def agent_id():
    return ID_FILE.read_text().strip() if ID_FILE.exists() else sys.exit("Run setup first.")


def build(env):
    config = json.loads((ROOT / "agent/config.json").read_text())
    agent = {
        **config["agent"],
        "system_prompt": (ROOT / "agent/prompt.md").read_text(),
        "voice_id": need(env, "VOICE_ID"),
        "webhook_url": sheet_url(env, "webhook", "RELAY_URL"),
    }
    tools = [
        {**{k: t[k] for k in ("name", "description", "parameters")}, "endpoint_url": sheet_url(env, t["action"], "RELAY_URL")}
        for t in config["tools"]
    ]
    return agent, tools


def voices(env):
    for v in items(api(env, "GET", "/voices?language=english&country=NG")):
        print(v["id"], "|", v["name"], "|", v.get("gender"), "| dialect:", v.get("supports_dialect_style"),
              "|", ", ".join(v.get("tags") or []))


def setup(env, dry_run=False):
    agent, tools = build(env)
    if dry_run:
        print(json.dumps({"agent": agent, "tools": tools}, indent=2).replace(env["SHEET_KEY"], "***"))
        return
    if ID_FILE.exists():
        aid = agent_id()
        api(env, "PATCH", f"/agents/{aid}", agent)
    else:
        aid = api(env, "POST", "/agents", agent)["id"]
        ID_FILE.write_text(aid)
    existing = {t["name"]: t["id"] for t in items(api(env, "GET", f"/agents/{aid}/tools"))}
    for t in tools:
        if t["name"] in existing:
            api(env, "PATCH", f"/agents/{aid}/tools/{existing[t['name']]}", t)
        else:
            api(env, "POST", f"/agents/{aid}/tools", t)
    print("Agent ready:", aid)


def check_sheet(env):
    # An unknown rider exercises the URL, key and sheet without starting a call.
    result = request("POST", sheet_url(env, "prep"), {"rider_id": "CHECK"})
    ok = result.get("error") == "rider not found"
    print("Sheet connection works." if ok else f"Sheet problem: {result}")

    # Same request Aethex makes, with redirects refused just as Aethex refuses them.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None

    urllib.request.install_opener(urllib.request.build_opener(NoRedirect))
    start = time.time()
    result = request("POST", sheet_url(env, "book", "RELAY_URL"), {"rider_id": "CHECK", "session_date": ""})
    ok = result.get("error") == "rider not found"
    print(f"Relay works ({time.time() - start:.1f}s)." if ok else f"Relay problem: {result}")


def prep(env, rider_id):
    aid = agent_id()
    result = request("POST", sheet_url(env, "prep"), {"rider_id": rider_id})
    if not result.get("ok"):
        sys.exit(f"Sheet refused: {result.get('error')}")
    api(env, "PATCH", f"/agents/{aid}", {"dynamic_variables": result["variables"]})
    print(json.dumps(result["variables"], indent=2))
    print("Loaded. Start a browser test call from the Aethex dashboard now.")


def results(env, count):
    out = ROOT / "results"
    out.mkdir(exist_ok=True)
    mine = [c for c in items(api(env, "GET", "/conversations?limit=100")) if c.get("agent_id") == agent_id()]
    for c in sorted(mine, key=lambda c: c.get("created_at") or "", reverse=True)[:count]:
        c["transcript"] = api(env, "GET", f"/conversations/{c['id']}/transcript")
        (out / f"{c['id']}.json").write_text(json.dumps(c, indent=2, ensure_ascii=False))
        print("Saved", c["id"], c.get("created_at"))


def main():
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    env, command = load_env(), args[0]
    if command == "voices":
        voices(env)
    elif command == "setup":
        setup(env, "--dry-run" in args)
    elif command == "webhook-secret":
        # Aethex shows the secret only once, so keep it in .env without printing it.
        result = api(env, "POST", "/usage/webhook-secret/rotate")
        secret = next((v for k, v in result.items() if "secret" in k and isinstance(v, str)), json.dumps(result))
        kept = [l for l in (ROOT / ".env").read_text().splitlines() if not l.startswith("AETHEX_WEBHOOK_SECRET=")]
        (ROOT / ".env").write_text("\n".join(kept + [f"AETHEX_WEBHOOK_SECRET={secret}"]) + "\n")
        print("Signing secret created and saved to .env.")
    elif command == "check-sheet":
        check_sheet(env)
    elif command == "prep" and len(args) == 2:
        prep(env, args[1])
    elif command == "results":
        results(env, int(args[1]) if len(args) > 1 else 5)
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
