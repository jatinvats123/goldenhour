// Serves the built web app (dist/) through the public tunnel: the phone pages and the full control room.
// It forwards three WebSockets to the Graft endpoints the browser uses: /gw/command (Python), /gw/hospital (.NET)
// and /gw/traffic (Node.js). Nothing else is reachable from the internet: no dev server, no Java gateway,
// no MCP. Dependency-free on purpose.
//   docker compose --profile tunnel up -d     (runs this in the "web" service, next to cloudflared)
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.env.DIST ?? "dist");
const PORT = Number(process.env.PORT ?? 8080);
const GATEWAYS = {
  "/gw/command": new URL(process.env.COMMAND_WS ?? "ws://localhost:7301/ws"),
  "/gw/hospital": new URL(process.env.HOSPITAL_WS ?? "ws://localhost:7201/ws"),
  "/gw/traffic": new URL(process.env.TRAFFIC_WS ?? "ws://localhost:7401/ws"),
};
// cloudflared's own report of its public name, for the control room's QR code (same as the dev server's proxy).
const TUNNEL_INFO = process.env.TUNNEL_INFO ?? "http://localhost:7900/quicktunnel";
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", // the 3D map's worker
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".glb": "model/gltf-binary", ".map": "application/json",
};

if (!fs.existsSync(path.join(ROOT, "index.html"))) {
  console.error(`No build in ${ROOT}: run "npm --prefix web run build" first.`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
  let rel;
  try { rel = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname); } catch { return void res.writeHead(400).end(); }
  if (rel === "/tunnel-info") {
    // Pass on only the hostname, so nothing else cloudflared reports leaves the machine.
    return void http.get(TUNNEL_INFO, (up) => {
      let body = "";
      up.on("data", (c) => { body += c; });
      up.on("end", () => {
        let hostname = "";
        try { hostname = String(JSON.parse(body).hostname ?? ""); } catch { /* not running */ }
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache" }).end(JSON.stringify({ hostname }));
      });
    }).on("error", () => res.writeHead(502, { "Content-Type": "application/json" }).end("{}"));
  }
  let file = path.join(ROOT, path.normalize(rel));
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) return void res.writeHead(403).end();
  fs.stat(file, (err, st) => {
    // Single-page app: /report and /track/<token> are routes inside index.html.
    if (err || !st.isFile()) file = path.join(ROOT, "index.html");
    const hashed = file.includes(`${path.sep}assets${path.sep}`);
    res.writeHead(200, {
      "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    if (req.method === "HEAD") return void res.end();
    fs.createReadStream(file).pipe(res);
  });
});

// The browser's Graft connections: pipe each WebSocket upgrade to its gateway, path rewritten to /ws.
server.on("upgrade", (req, socket, head) => {
  const target = GATEWAYS[new URL(req.url ?? "/", "http://x").pathname];
  if (!target) return void socket.destroy();
  const upstream = net.connect(Number(target.port || 80), target.hostname, () => {
    const lines = [`GET ${target.pathname} HTTP/1.1`, `Host: ${target.host}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (!/^host$/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});

server.listen(PORT, () => console.log(`GoldenHour web on :${PORT} (from ${ROOT}); `
  + Object.entries(GATEWAYS).map(([p, u]) => `${p} -> ${u.href}`).join(", ")));
