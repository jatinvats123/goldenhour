"""Minimal MCP client for smoke tests: python tools/mcp_probe.py <mcp-url> list | call <tool> '<json-args>'"""
import json
import sys
import urllib.request

HEADERS = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}


def post(url, body, sid=None):
    h = dict(HEADERS)
    if sid:
        h["Mcp-Session-Id"] = sid
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=h, method="POST")
    with urllib.request.urlopen(req, timeout=60) as r:
        raw = r.read().decode()
        return r.headers.get("Mcp-Session-Id"), (json.loads(raw) if raw.strip() else None)


def session(url):
    sid, _ = post(url, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "probe", "version": "1"}}})
    post(url, {"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
    return sid


def main():
    url, cmd = sys.argv[1], sys.argv[2]
    sid = session(url)
    if cmd == "list":
        _, res = post(url, {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}, sid)
        for t in res["result"]["tools"]:
            params = ", ".join(f"{k}:{v.get('type')}" for k, v in t["inputSchema"].get("properties", {}).items())
            print(f"- {t['name']}({params})\n    {t.get('description', '')[:160]}")
    else:
        args = json.loads(sys.argv[4]) if len(sys.argv) > 4 else {}
        _, res = post(url, {"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                            "params": {"name": sys.argv[3], "arguments": args}}, sid)
        if "error" in res:
            print("ERROR", res["error"])
            return
        sc = res["result"].get("structuredContent", {}).get("value")
        text = sc if sc is not None else res["result"]["content"][0]["text"]
        try:
            print(json.dumps(json.loads(text), indent=2)[:3000])
        except (TypeError, ValueError):
            print(str(text)[:3000])


if __name__ == "__main__":
    main()
