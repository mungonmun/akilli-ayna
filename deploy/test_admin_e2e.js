// Admin paneli uçtan uca test: sahte sunucu + headless Chrome (CDP)
// Kullanım: node deploy/test_admin_e2e.js
const http = require("http");
const fs = require("fs");
const { spawn } = require("child_process");

let cfgStore = JSON.parse(fs.readFileSync("mirror/config.json", "utf8"));
const posts = [];
const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  const json = (o, c = 200) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  if (url === "/admin") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(fs.readFileSync("mirror/admin.html")); }
  if (url === "/" ) { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(fs.readFileSync("mirror/mirror-dashboard.html")); }
  if (url === "/api/config" && req.method === "GET") return json(cfgStore);
  if (url === "/api/config" && req.method === "POST") {
    let b = ""; req.on("data", c => b += c); req.on("end", () => { const j = JSON.parse(b); if (j.layouts) cfgStore = j; posts.push(url); json({ ok: true }); }); return;
  }
  if (url === "/api/events") { res.writeHead(200, { "Content-Type": "text/event-stream" }); return res.write(": hi\n\n"); }
  if (url.startsWith("/api/system/screen")) return json({ ok: true, active: true });
  if (url.startsWith("/api/system")) return json({ cpu: 30, cores: 4, temp: 45, ram: 50, usedMemGB: "1.0", totalMemGB: "2.0", uptime: 100, uptimeStr: "1dk" });
  if (url.startsWith("/api/photos")) return json({ local: [], google: [] });
  res.writeHead(404); res.end();
});

server.listen(3998, async () => {
  const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
    "--headless=new", "--remote-debugging-port=9230", "--disable-gpu", "--window-size=1440,900",
    "--user-data-dir=/tmp/chrome-e2e-" + Date.now()]);
  await new Promise(r => setTimeout(r, 1500));
  const req = http.request("http://127.0.0.1:9230/json/new?http://127.0.0.1:3998/admin", { method: "PUT" }, (cRes) => {
    let raw = ""; cRes.on("data", c => raw += c);
    cRes.on("end", async () => {
      const page = JSON.parse(raw);
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      let id = 1;
      const send = (method, params = {}) => new Promise(resolve => {
        const my = id++;
        const h = ev => { const d = JSON.parse(ev.data); if (d.id === my) { ws.removeEventListener("message", h); resolve(d.result || {error: d.error}); } };
        ws.addEventListener("message", h); ws.send(JSON.stringify({ id: my, method, params }));
      });
      const errors = [];
      ws.addEventListener("message", ev => {
        const d = JSON.parse(ev.data);
        if (d.method === "Runtime.exceptionThrown") {
          const e = d.params.exceptionDetails;
          errors.push((e.exception && e.exception.description) || e.text);
        }
      });
      const ev = async (expr) => (async()=>{const r=await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); return r.result? r.result.value ?? r.exceptionDetails?.exception?.description ?? r.result.description : JSON.stringify(r);})();
      ws.onopen = async () => {
        await send("Runtime.enable");
        await new Promise(r => setTimeout(r, 3000));
        const out = {};
        out.modalVisible = await ev(`(async()=>{localStorage.removeItem("mirror-admin-token");const p=api("/api/config",{method:"POST",body:"{}"});await new Promise(r=>setTimeout(r,300));const v=document.getElementById("modal").classList.contains("open");document.getElementById("modal-input").value="test";document.getElementById("modal-ok").click();await p;return v;})()`);
        // 1) Modül galerisi
        out.gallery = await ev(`(async()=>{
          show('layout');
          await new Promise(r=>setTimeout(r,300));
          openGallery();
          await new Promise(r=>setTimeout(r,200));
          const m=document.getElementById('gallery');
          const visible = m.classList.contains('open');
          const count=()=>Object.entries(widgets()).filter(([id,w])=>w.enabled!==false&&meta(id)).length;
          const before=count();
          const btn=document.querySelector('#gallery-grid .gal-item:not(.added)');
          btn&&btn.click();
          await new Promise(r=>setTimeout(r,300));
          return {visible, addBtn: !!btn, before, after:count(), closed:!m.classList.contains('open'), selected: sel, drawerTitle: document.getElementById('drawer-title').textContent, overlay:document.querySelectorAll('.ovbox').length};
        })()`);
        out.hit = await ev(`(async()=>{
          select(null);
          await new Promise(r=>setTimeout(r,300));
          const b=[...document.querySelectorAll(".ovbox")].find(x=>x.dataset.id!=="photos"); const r=b.getBoundingClientRect();
          const x=r.left+r.width/2,y=r.top+r.height/2;
          const el=document.elementFromPoint(x,y);
          return {w:r.width,h:r.height,hitIsBox:el===b||b.contains(el),x,y,id:b.dataset.id};
        })()`);
        if (out.hit && out.hit.x) {
          const { x, y } = out.hit;
          const m = (type, px, py) => send("Input.dispatchMouseEvent", { type, x: px, y: py, button: "left", buttons: type==="mouseReleased"?0:1, clickCount: 1 });
          const pos = () => ev("JSON.stringify([widgets()[\"" + out.hit.id + "\"].x, widgets()[\"" + out.hit.id + "\"].y])");
          const before = await pos();
          await m("mousePressed", x, y); for (let i=1;i<=10;i++) await m("mouseMoved", x+i*12, y+i*12); await m("mouseReleased", x+120, y+120);
          await new Promise(r=>setTimeout(r,400));
          out.drag = { before, after: await pos() };
          await ev("select(null)");
          const r2 = await ev("(()=>{const r=document.querySelector('.ovbox[data-id=\"" + out.hit.id + "\"]').getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]})()");
          await m("mousePressed", r2[0], r2[1]); await m("mouseReleased", r2[0], r2[1]);
          await new Promise(r=>setTimeout(r,300));
          out.tapSelects = await ev("sel");
        }
        // 2) Not gönder / sil
        out.note = await ev(`(async()=>{
          openNote();
          document.getElementById('note-input').value='TESTNOTU';
          document.getElementById('note-send').click();
          await new Promise(r=>setTimeout(r,600));
          const sent=Object.values(widgets()).some(w=>w.noteText==='TESTNOTU'&&w.enabled!==false);
          openNote();
          document.getElementById('note-clear').click();
          await new Promise(r=>setTimeout(r,600));
          const cleared=!Object.values(widgets()).some(w=>w.noteText==='TESTNOTU');
          return {sent, cleared};
        })()`);
        // 3) Her sayfada tüm butonlara tıkla (tehlikeli/kalıcı olanlar hariç)
        out.clicked = await ev(`(async()=>{
          let n=0;
          const skip=/logout|deploy|reload-btn|side-screen|note-clear|w-remove/;
          for (const v of ['layout','plan','photos','settings']) {
            show(v); await new Promise(r=>setTimeout(r,200));
            if (v==='layout') select(Object.keys(widgets()).find(k=>widgets()[k].enabled!==false&&meta(k)));
            const sel_ = '.view.on button, #drawer button';
            for(let i=0;i<document.querySelectorAll(sel_).length && i<200;i++){
              const b=document.querySelectorAll(sel_)[i];
              if(skip.test(b.id||'')||b.dataset.act==='del'||b.closest('.modal')) continue;
              sessionStorage.setItem("lastbtn", v+": "+(b.id||b.className)+"|"+b.textContent.trim().slice(0,30));
              try{ b.click(); n++; }catch(e){}
              await new Promise(r=>setTimeout(r,30));
              const mo=document.getElementById('modal');
              if (mo.classList.contains('open')) document.getElementById('modal-cancel').click();
              document.querySelectorAll('.modal.open').forEach(m=>m.classList.remove('open'));
            }
          }
          return n;
        })()`);
        out.last = await ev("sessionStorage.getItem('lastbtn')");
        out.posts = posts.length;
        console.log(JSON.stringify(out, null, 2));
        console.log("HATALAR:", errors.length); errors.slice(0, 10).forEach(e => console.log(" -", e.split("\n").slice(0, 3).join(" | ")));
        chrome.kill(); server.close(); process.exit(0);
      };
    });
  });
  req.end();
});
