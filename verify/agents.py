# Drive the agents panel on the chat page (or the canvas page's chat drawer) in headless Chrome
# over CDP on 127.0.0.1: open the tree and a run's viewer, optionally steer or abort, screenshot each step.
#   python verify/agents.py <chat-url-with-?t=token> <out-dir> <run-name-substring> [look|steer|abort] [steer text] [watch-seconds]
import base64, json, os, subprocess, sys, tempfile, time, urllib.request
import websocket

url, out_dir, needle = sys.argv[1], sys.argv[2], sys.argv[3]
mode = sys.argv[4] if len(sys.argv) > 4 else "look"
steer_text = sys.argv[5] if len(sys.argv) > 5 else ""
watch = float(sys.argv[6]) if len(sys.argv) > 6 else 0
os.makedirs(out_dir, exist_ok=True)
chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
prof = tempfile.mkdtemp(prefix="workhub-agents-")
port = 9354
subprocess.Popen([chrome, "--headless=new", "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
                  "--user-data-dir=" + prof, "--no-first-run", "--window-size=1400,1000", "about:blank"],
                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def kill_tree():
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{prof}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


try:
    for _ in range(40):
        try:
            tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=2))
            break
        except Exception:
            time.sleep(0.5)
    tab = [t for t in tabs if t.get("type") == "page"][0]
    ws = websocket.create_connection(tab["webSocketDebuggerUrl"], timeout=30)
    n = [0]

    def call(method, **params):
        n[0] += 1
        ws.send(json.dumps({"id": n[0], "method": method, "params": params}))
        while True:
            m = json.loads(ws.recv())
            if m.get("id") == n[0]:
                return m

    def js(expr):
        r = call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
        return r.get("result", {}).get("result", {}).get("value")

    def shot(name):
        r = call("Page.captureScreenshot", format="png")
        open(os.path.join(out_dir, name), "wb").write(base64.b64decode(r["result"]["data"]))
        print("saved", name, flush=True)

    call("Emulation.setDeviceMetricsOverride", width=1400, height=1000, deviceScaleFactor=1, mobile=False)
    call("Page.enable")
    call("Page.navigate", url=url)
    time.sleep(4)
    # On the canvas page the chat lives in a drawer; open it first.
    if js("!!document.getElementById('chat-toggle-btn')"):
        js("document.getElementById('chat-toggle-btn').click()")
        time.sleep(3)
    js("document.querySelector('.chat-agents-toggle-btn').click()")
    time.sleep(1.5)
    print("TREE:", js("document.querySelector('.chat-agents-tree')?.innerText"), flush=True)
    shot("1-tree.png")
    picked = js(f"""(() => {{
        const row = [...document.querySelectorAll('.chat-agents-row')].find(r => r.innerText.includes({json.dumps(needle)}));
        if (!row) return false; row.click(); return true; }})()""")
    print("opened viewer:", picked, flush=True)
    time.sleep(3)
    print("VIEWER:", (js("document.querySelector('.chat-agents-viewer')?.innerText") or "")[-1500:], flush=True)
    shot("2-viewer.png")
    if mode == "steer":
        js(f"""(() => {{ const t = document.querySelector('.chat-agents-steer-input'); t.value = {json.dumps(steer_text)};
            [...document.querySelectorAll('.chat-agents-viewer-footer button')].find(b => b.textContent === 'Steer').click(); }})()""")
        time.sleep(3)
        print("STEER STATUS:", js("document.querySelector('.chat-agents-steer-status')?.innerText"), flush=True)
        shot("3-steered.png")
    elif mode == "abort":
        js("""(() => { window.confirm = () => true;
            [...document.querySelectorAll('.chat-agents-viewer-footer button')].find(b => b.textContent === 'Abort').click(); })()""")
        time.sleep(4)
        print("ABORT STATUS:", js("document.querySelector('.chat-agents-steer-status')?.innerText"), flush=True)
        shot("3-aborted.png")
    if watch:
        time.sleep(watch)
        print("VIEWER LATER:", (js("document.querySelector('.chat-agents-viewer')?.innerText") or "")[-1500:], flush=True)
        shot("4-later.png")
        js("document.querySelector('.chat-agents-close')?.click()")
        time.sleep(1)
        print("TREE LATER:", js("document.querySelector('.chat-agents-tree')?.innerText"), flush=True)
        shot("5-tree-later.png")
finally:
    kill_tree()
