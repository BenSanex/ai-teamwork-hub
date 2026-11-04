# Drive the workhub chat API from the command line: send one prompt (or host command) and
# print a condensed event stream until the run settles.
#   python verify/drive.py <chat-url-with-?t=token> "<prompt>" [timeout-seconds]
#   python verify/drive.py <url> --options '{"model":{"provider":"claude-bridge","id":"..."}}'
import json, sys, threading, time, urllib.parse, urllib.request

url, text = sys.argv[1], sys.argv[2]
parsed = urllib.parse.urlparse(url)
base = f"{parsed.scheme}://{parsed.netloc}"
token = urllib.parse.parse_qs(parsed.query)["t"][0]


def post(path, body):
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "X-Canvas-Host-Token": token, "Origin": base})
    return json.load(urllib.request.urlopen(req, timeout=30))


if text == "--options":
    print(json.dumps(post("/api/options", json.loads(sys.argv[3])), indent=1)[:2000])
    sys.exit(0)
if text == "--transcript":
    snap = json.load(urllib.request.urlopen(f"{base}/api/transcript?t={token}", timeout=30))
    print(json.dumps({"sessionFile": snap.get("sessionFile"), "model": snap.get("model"), "messages": len(snap["transcript"]),
                      "first_user": next((m["content"] for m in snap["transcript"] if m["role"] == "user"), None)}, indent=1)[:2000])
    sys.exit(0)

timeout = float(sys.argv[3]) if len(sys.argv) > 3 else 180
done = threading.Event()
deltas = [0]


def listen():
    resp = urllib.request.urlopen(f"{base}/api/events?t={token}", timeout=timeout)
    event = None
    for raw in resp:
        line = raw.decode("utf8").rstrip("\n")
        if line.startswith("event: "):
            event = line[7:]
        elif line.startswith("data: ") and event:
            data = json.loads(line[6:])
            if event == "message_update":
                deltas[0] += 1
                if deltas[0] in (1, 10, 50):
                    print(f"  message_update #{deltas[0]}")
            elif event == "tool_execution_start":
                print(f"  tool start: {data.get('toolName')} {json.dumps(data.get('args'))[:200]}")
            elif event == "tool_execution_end":
                print(f"  tool end: {data.get('toolName')} error={data.get('isError')}")
            elif event == "init":
                print(f"  init: {len(data['transcript'])} messages, session={data.get('sessionFile')}")
            elif event == "message_end":
                m = data.get("message", {})
                if m.get("role") == "assistant":
                    texts = [c.get("text", "") for c in m.get("content", []) if c.get("type") == "text"]
                    print(f"  assistant: {' '.join(texts)[:400]!r}")
            elif event in ("ui_request", "ui_event", "host_error", "model_select"):
                print(f"  {event}: {json.dumps(data)[:300]}")
            elif event == "agent_settled":
                print("  agent_settled")
                done.set()
                return


t = threading.Thread(target=listen, daemon=True)
t.start()
time.sleep(1)
print("POST", post("/api/prompt", {"text": text}))
done.wait(timeout)
print(f"done={done.is_set()} message_updates={deltas[0]}")
