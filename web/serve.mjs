// Serves the built web app (dist/) to judges' phones through the public tunnel, and forwards exactly one
// WebSocket: /gw/command -> the Python command engine's Graft endpoint. Nothing else is reachable from the
// internet: no dev server, no hospital or traffic gateway, no MCP. Dependency-free on purpose.
//   docker compose --profile tunnel up -d     (runs this in the "web" service, next to cloudflared)
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(process.env.DIST ?? "dist");
const PORT = Number(process.env.PORT ?? 8080);
const COMMAND = new URL(process.env.COMMAND_WS ?? "ws://localhost:7301/ws");
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".map": "application/json",
};

if (!fs.existsSync(path.join(ROOT, "index.html"))) {
  console.error(`No build in ${ROOT}: run "npm --prefix web run build" first.`);
  process.exit(1);
}

const server = http.createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
  let rel;
  try { rel = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname); } catch { return void res.writeHead(400).end(); }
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

// The phone pages' Graft connection: pipe the WebSocket upgrade to the command gateway, path rewritten to /ws.
server.on("upgrade", (req, socket, head) => {
  if (new URL(req.url ?? "/", "http://x").pathname !== "/gw/command") return void socket.destroy();
  const upstream = net.connect(Number(COMMAND.port || 80), COMMAND.hostname, () => {
    const lines = [`GET ${COMMAND.pathname} HTTP/1.1`, `Host: ${COMMAND.host}`];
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

server.listen(PORT, () => console.log(`GoldenHour phone pages on :${PORT} (from ${ROOT}); /gw/command -> ${COMMAND.href}`));
