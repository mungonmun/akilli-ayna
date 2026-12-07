// Bir sayfayı headless Chrome'da açar; JS hataları, console.error ve başarısız istekleri listeler.
// Kullanım: node deploy/test_page_errors.js http://akilli-ayna:3001/ [saniye]
const http = require("http");
const { spawn } = require("child_process");
const url = process.argv[2] || "http://akilli-ayna:3001/";
const secs = parseInt(process.argv[3] || "15", 10);
(async () => {
  const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
    "--headless=new", "--remote-debugging-port=9231", "--disable-gpu", "--window-size=1080,1920",
    "--user-data-dir=/tmp/chrome-pe-" + Date.now()]);
  await new Promise(r => setTimeout(r, 1500));
  const req = http.request("http://127.0.0.1:9231/json/new?about:blank", { method: "PUT" }, (res) => {
    let raw = ""; res.on("data", c => raw += c);
    res.on("end", async () => {
      const ws = new WebSocket(JSON.parse(raw).webSocketDebuggerUrl);
      let id = 1; const send = (method, params = {}) => ws.send(JSON.stringify({ id: id++, method, params }));
      const seen = new Map(); const reqs = new Map();
      const note = (k) => seen.set(k, (seen.get(k) || 0) + 1);
      ws.onmessage = (ev) => {
        const d = JSON.parse(ev.data), p = d.params;
        if (d.method === "Runtime.exceptionThrown") note("EXC " + ((p.exceptionDetails.exception || {}).description || p.exceptionDetails.text).split("\n").slice(0, 2).join(" | "));
        if (d.method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "warning")) note("CON." + p.type + " " + p.args.map(a => a.value || a.description).join(" ").slice(0, 200));
        if (d.method === "Network.requestWillBeSent") reqs.set(p.requestId, p.request.url);
        if (d.method === "Network.responseReceived" && p.response.status >= 400) note("HTTP " + p.response.status + " " + p.response.url.slice(0, 120));
        if (d.method === "Network.loadingFailed" && !p.canceled) note("FAIL " + (reqs.get(p.requestId) || "").slice(0, 120) + " " + p.errorText);
      };
      ws.onopen = () => { send("Runtime.enable"); send("Network.enable"); send("Page.enable"); send("Page.navigate", { url }); };
      await new Promise(r => setTimeout(r, secs * 1000));
      console.log("URL:", url);
      if (!seen.size) console.log("Hata yok");
      for (const [k, v] of seen) console.log(v + "x", k);
      chrome.kill(); process.exit(0);
    });
  });
  req.end();
})();
