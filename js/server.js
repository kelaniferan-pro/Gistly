// ======================================================
// Gistly server - keeps ONE copy of all the data so every
// device (phones, laptops, the admin) sees the same thing.
//
// Run it:   node server.js
// Open:     http://localhost:3000
// ======================================================
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");

// Everything is saved in data.json:  { version, keys: { name: { v, value } } }
let db = { version: 0, keys: {} };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); } catch (e) { /* first run */ }

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA_FILE, JSON.stringify(db), () => {}), 300);
}

// Only these three files are shared with browsers (never data.json or server.js)
const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/index.css": ["index.css", "text/css; charset=utf-8"],
  "/script.js": ["script.js", "text/javascript; charset=utf-8"]
};

function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readJson(req, done) {
  const chunks = [];
  let size = 0;
  req.on("data", c => {
    size += c.length;
    if (size > 60e6) req.destroy(); // refuse huge uploads
    else chunks.push(c);
  });
  req.on("end", () => {
    try { done(null, JSON.parse(Buffer.concat(chunks).toString() || "{}")); }
    catch (e) { done(e); }
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");

  // What changed since version N? (the browser asks every second or so)
  if (url.pathname === "/api/changes" && req.method === "GET") {
    const since = Number(url.searchParams.get("since")) || 0;
    const keys = {};
    for (const [name, entry] of Object.entries(db.keys)) if (entry.v > since) keys[name] = entry;
    return sendJson(res, 200, { version: db.version, keys });
  }

  // Save one piece of data. "base" = the version the browser last saw.
  // If someone else saved in the meantime we answer 409 and the browser merges the two.
  if (url.pathname.startsWith("/api/key/") && req.method === "PUT") {
    const name = decodeURIComponent(url.pathname.slice("/api/key/".length));
    return readJson(req, (err, body) => {
      if (err) return sendJson(res, 400, { error: "bad json" });
      const current = db.keys[name];
      const currentV = current ? current.v : 0;
      if (!body.force && (body.base || 0) !== currentV) {
        return sendJson(res, 409, { v: currentV, value: current ? current.value : null });
      }
      db.version += 1;
      db.keys[name] = { v: db.version, value: body.value === undefined ? null : body.value };
      saveSoon();
      sendJson(res, 200, { v: db.version });
    });
  }

  const file = FILES[url.pathname];
  if (file && req.method === "GET") {
    return fs.readFile(path.join(__dirname, file[0]), (err, data) => {
      if (err) { res.writeHead(404); return res.end("Not found"); }
      res.writeHead(200, { "Content-Type": file[1], "Cache-Control": "no-store" });
      res.end(data);
    });
  }

  res.writeHead(404);
  res.end("Not found");
}).listen(PORT, () => {
  console.log("Gistly is running!");
  console.log("Open this on the computer:   http://localhost:" + PORT);
  console.log("On phones (same Wi-Fi), use:  http://<this computer's IP address>:" + PORT);
});