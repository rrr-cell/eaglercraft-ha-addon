// Serves the Eaglercraft clients and proxies their WebSocket traffic to the
// local Paper/EaglerXServer listener, so both work through one HTTPS tunnel.
const http = require("http");
const fs = require("fs");
const zlib = require("zlib");
const WebSocket = require("ws");

const PORT = Number(process.env.PORT || 8793);
const UPSTREAM = process.env.UPSTREAM || "ws://127.0.0.1:25565/";
const BASE = process.env.WEB_BASE || "/opt/eaglercraft/web";
const ADDRESS_FILE = process.env.ADDRESS_FILE || "/data/address.txt";
const PUBLIC_ADDRESS = process.env.PUBLIC_ADDRESS || "";

const CLIENTS = {
  "/play": BASE + "/client-1.12.2.html",
  "/play112": BASE + "/client-1.12.2.html",
  "/play262": BASE + "/client-26.2.html",
  "/play18": BASE + "/client.html",
};
const LANDING = BASE + "/landing.html";
const SKIN_PAGE = BASE + "/skins.html";
const SKIN_DIR = BASE + "/skins/";

function currentAddress() {
  if (PUBLIC_ADDRESS) return PUBLIC_ADDRESS;
  try {
    const value = fs.readFileSync(ADDRESS_FILE, "utf8").trim();
    if (value) return value;
  } catch {}
  return "ws://homeassistant.local:8793/mc";
}

const cache = new Map();

function loadFile(path, type) {
  const stat = fs.statSync(path);
  const isHtml = !type || type.startsWith("text/html");
  const address = isHtml ? currentAddress() : "";
  const key = type + ":" + path + ":" + stat.mtimeMs + ":" + address;
  let entry = cache.get(key);
  if (!entry) {
    let raw = fs.readFileSync(path);
    if (isHtml && path === LANDING) {
      raw = Buffer.from(
        raw.toString("utf8").replace(
          /(<code id="addr">)[^<]*(<\/code>)/,
          `$1${address}$2`
        )
      );
    }
    entry = {
      raw,
      gz: isHtml ? zlib.gzipSync(raw, { level: 6 }) : null,
      isHtml,
      etag: `"${Math.floor(stat.mtimeMs)}-${raw.length}-${address.length}"`,
    };
    cache.set(key, entry);
  }
  return entry;
}

function sendFile(req, res, path, type) {
  const entry = loadFile(path, type);
  const headers = {
    "Content-Type": type || "text/html; charset=utf-8",
    "Vary": "Accept-Encoding",
    "Cache-Control": "no-cache",
    "ETag": entry.etag,
  };
  if (req.headers["if-none-match"] === entry.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const acceptsGzip = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  const useGzip = entry.gz && acceptsGzip;
  const body = useGzip ? entry.gz : entry.raw;
  if (useGzip) headers["Content-Encoding"] = "gzip";
  res.writeHead(200, headers);
  res.end(body);
}

const server = http.createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/health") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }
  if (path === "/address") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" });
    res.end(currentAddress());
    return;
  }
  try {
    if (path === "/skins") {
      sendFile(req, res, SKIN_PAGE);
    } else if (path.startsWith("/skins/")) {
      const name = path.slice(7);
      if (!/^[A-Za-z0-9_-]+\.png$/.test(name)) throw new Error("invalid skin name");
      sendFile(req, res, SKIN_DIR + name, "image/png");
    } else {
      sendFile(req, res, CLIENTS[path] || LANDING);
    }
  } catch (err) {
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("client file missing: " + err.message);
  }
});

const wss = new WebSocket.Server({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path !== "/mc") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (client) => {
    const upstream = new WebSocket(UPSTREAM, { handshakeTimeout: 10000 });
    const queue = [];

    client.on("message", (data, isBinary) => {
      const frame = { data, isBinary };
      if (upstream.readyState === WebSocket.OPEN) upstream.send(frame.data, { binary: frame.isBinary });
      else queue.push(frame);
    });

    upstream.on("open", () => {
      for (const frame of queue) upstream.send(frame.data, { binary: frame.isBinary });
      queue.length = 0;
    });

    upstream.on("message", (data, isBinary) => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });

    const closeBoth = (code, reason) => {
      try { client.close(code, reason); } catch {}
      try { upstream.close(code, reason); } catch {}
    };
    client.on("close", (code, reason) => closeBoth(code, reason.toString()));
    upstream.on("close", (code, reason) => closeBoth(code, reason.toString()));
    client.on("error", () => closeBoth(1006));
    upstream.on("error", (err) => {
      console.error("upstream ws error:", err.message);
      closeBoth(1011, "upstream error");
    });
  });
});

server.listen(PORT, "0.0.0.0", () => console.log(`Eaglercraft proxy on ${PORT}`));
