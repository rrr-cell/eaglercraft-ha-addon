// Serves the Eaglercraft clients and proxies their WebSocket traffic to the
// local Paper/EaglerXServer listener, so both work through one HTTPS tunnel.
const http = require("http");
const net = require("net");
const crypto = require("crypto");
const fs = require("fs");
const zlib = require("zlib");
const WebSocket = require("ws");

const PORT = Number(process.env.PORT || 8793);
const UPSTREAM = process.env.UPSTREAM || "ws://127.0.0.1:25565/";
const BASE = process.env.WEB_BASE || "/opt/eaglercraft/web";
const ADDRESS_FILE = process.env.ADDRESS_FILE || "/data/address.txt";
const PUBLIC_ADDRESS = process.env.PUBLIC_ADDRESS || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const RCON_HOST = process.env.RCON_HOST || "127.0.0.1";
const RCON_PORT = Number(process.env.RCON_PORT || 25575);
const RCON_PASSWORD = process.env.RCON_PASSWORD || "";
const LOG_FILE = process.env.LOG_FILE || "/data/logs/server.log";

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

// --- Admin console -----------------------------------------------------------

function adminHeaders(extra) {
  return Object.assign(
    {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
    extra || {}
  );
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function requireAdmin(req, res) {
  if (!ADMIN_PASSWORD) {
    res.writeHead(404, adminHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
    res.end("not found\n");
    return false;
  }
  const match = /^Basic\s+(.+)$/i.exec(req.headers.authorization || "");
  if (match) {
    try {
      const decoded = Buffer.from(match[1], "base64").toString("utf8");
      const split = decoded.indexOf(":");
      const user = split >= 0 ? decoded.slice(0, split) : "";
      const pass = split >= 0 ? decoded.slice(split + 1) : "";
      if (user === "admin" && safeEqual(pass, ADMIN_PASSWORD)) return true;
    } catch {}
  }
  res.writeHead(
    401,
    adminHeaders({
      "WWW-Authenticate": 'Basic realm="Minecraft admin", charset="UTF-8"',
      "Content-Type": "text/plain; charset=utf-8",
    })
  );
  setTimeout(() => res.end("Authentication required\n"), 600);
  return false;
}

function rconPacket(id, type, body) {
  const payload = Buffer.from(body, "utf8");
  const buf = Buffer.alloc(14 + payload.length);
  buf.writeInt32LE(10 + payload.length, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  payload.copy(buf, 12);
  buf.writeInt16LE(0, 12 + payload.length);
  return buf;
}


function readLog(after) {
  const maxBytes = 64 * 1024;
  let stat;
  let logPath = LOG_FILE;
  try {
    stat = fs.statSync(logPath);
  } catch (err) {
    try {
      logPath = "/data/server/logs/latest.log";
      stat = fs.statSync(logPath);
    } catch (err2) {
      return { text: "", next: 0, reset: true };
    }
  }
  const size = stat.size;
  let start = Number(after);
  if (!Number.isFinite(start) || start < 0 || start > size) {
    start = Math.max(0, size - maxBytes);
  }
  if (size - start > maxBytes) start = size - maxBytes;
  const fd = fs.openSync(logPath, "r");
  try {
    const len = size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    let text = buf.toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return { text: text, next: size, reset: false };
  } finally {
    fs.closeSync(fd);
  }
}
function rconExec(command) {
  return new Promise((resolve, reject) => {
    if (!RCON_PASSWORD) {
      reject(new Error("RCON password is not configured"));
      return;
    }

    const socket = net.createConnection({ host: RCON_HOST, port: RCON_PORT });
    socket.setNoDelay(true);

    let buffer = Buffer.alloc(0);
    let output = "";
    let authed = false;
    let finished = false;
    let idle = null;
    const overall = setTimeout(() => finish(new Error("RCON timeout")), 6000);

    function finish(err, text) {
      if (finished) return;
      finished = true;
      clearTimeout(overall);
      if (idle) clearTimeout(idle);
      socket.destroy();
      if (err) reject(err);
      else resolve(text || "");
    }

    function armIdle() {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => finish(null, output), 500);
    }

    socket.on("connect", () => socket.write(rconPacket(1, 3, RCON_PASSWORD)));

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const len = buffer.readInt32LE(0);
        if (buffer.length < 4 + len) break;
        const packet = buffer.subarray(4, 4 + len);
        buffer = buffer.subarray(4 + len);
        const id = packet.readInt32LE(0);
        const type = packet.readInt32LE(4);
        const body = packet.subarray(8, packet.length - 2).toString("utf8");

        if (type === 2) {
          if (id === -1) {
            finish(new Error("RCON authentication failed"));
            return;
          }
          authed = true;
          socket.write(rconPacket(2, 2, command));
        } else if (type === 0 && authed) {
          output += body;
          if (output.length > 65536) {
            finish(null, output.slice(0, 65536) + "\n... output truncated");
            return;
          }
          if (!body) {
            finish(null, output);
            return;
          }
          armIdle();
        }
      }
    });

    socket.on("error", (err) => finish(err));
    socket.on("close", () => finish(null, output));
  });
}

const ADMIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Minecraft Admin Console</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: flex; flex-direction: column;
         background: #0d1117; color: #e6edf3;
         font: 15px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  header { display: flex; align-items: baseline; gap: 12px; padding: 12px 16px;
           border-bottom: 1px solid #30363d; background: #161b22; }
  h1 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: .2px; }
  #status { margin-left: auto; color: #8b949e; font-size: 12px; }
  main { flex: 1; display: flex; flex-direction: column; min-height: 0; padding: 12px 16px; gap: 10px; }
  #out { flex: 1; margin: 0; overflow: auto; white-space: pre-wrap; word-break: break-word;
         background: #0d1117; border: 1px solid #21262d; border-radius: 8px; padding: 12px; }
  #out .cmd { color: #79c0ff; }
  #out .err { color: #ff7b72; }
  #out .sys { color: #8b949e; }
  #out .log { color: #c9d1d9; }
  #out .chat { color: #7ee787; }
  .toolbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; color: #8b949e; font-size: 13px; }
  .toolbar select { background: #161b22; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 4px 8px; font: inherit; }
  .chk { display: inline-flex; align-items: center; gap: 6px; }
  #hint { margin-left: auto; }
  form { display: flex; align-items: center; gap: 8px; background: #161b22;
         border: 1px solid #30363d; border-radius: 8px; padding: 8px 12px; }
  .prompt { color: #3fb950; font-weight: 700; }
  input { flex: 1; background: transparent; border: 0; outline: 0; color: #e6edf3;
          font: inherit; padding: 4px 0; }
  small { color: #8b949e; }
</style>
</head>
<body>
<header>
  <h1>Minecraft Admin Console</h1>
  <span id="status">ready</span>
</header>
<main>
  <div class="toolbar">
    <label>Mode
      <select id="mode">
        <option value="command">Command</option>
        <option value="chat">Chat</option>
      </select>
    </label>
    <label class="chk"><input type="checkbox" id="follow" checked> Follow live log</label>
    <small id="hint">Commands run as server console. Chat sends “say [Console] …”.</small>
  </div>
  <pre id="out"></pre>
  <form id="f">
    <span class="prompt" id="prompt">&gt;</span>
    <input id="cmd" autocomplete="off" spellcheck="false" autofocus placeholder="list, tps, op &lt;player&gt;, say hello ...">
    <small>Enter</small>
  </form>
</main>
<script>
(function () {
  var out = document.getElementById('out');
  var cmd = document.getElementById('cmd');
  var status = document.getElementById('status');
  var mode = document.getElementById('mode');
  var follow = document.getElementById('follow');
  var prompt = document.getElementById('prompt');
  var history = [];
  var at = -1;
  var logPos = 0;
  var pulling = false;
  var dropped = 0;
  var maxLines = 2000;

  function trim() {
    while (out.children.length > maxLines) out.removeChild(out.firstChild);
  }

  function append(text, cls) {
    var span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = text + '\n';
    out.appendChild(span);
    trim();
    out.scrollTop = out.scrollHeight;
  }

  function appendLog(text) {
    if (!text) return;
    var lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var chat = /<[^>]+>\s/.test(line) || /\[Server\]/.test(line) || /\bissued server command:/.test(line);
      var warn = /WARN|ERROR|Exception/.test(line);
      append(line, chat ? 'chat' : (warn ? 'err' : 'log'));
    }
  }

  function pullLog() {
    if (pulling) return;
    pulling = true;
    fetch('/admin/log?after=' + encodeURIComponent(String(logPos)), {
      headers: { 'X-Admin-Console': '1' }
    }).then(function (r) {
      if (!r.ok) throw new Error('log HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      if (j.reset) logPos = 0;
      if (j.text) appendLog(j.text);
      if (typeof j.next === 'number') logPos = j.next;
      if (dropped) { status.textContent = 'ready'; dropped = 0; }
    }).catch(function (e) {
      dropped++;
      if (dropped === 1 || dropped % 10 === 0) status.textContent = 'log reconnecting...';
    }).then(function () { pulling = false; });
  }

  function setMode() {
    var chat = mode.value === 'chat';
    prompt.textContent = chat ? '#' : '>';
    cmd.placeholder = chat ? 'Type a message to send as [Console]...' : 'list, tps, op <player>, say hello ...';
  }

  function send() {
    var value = cmd.value.trim();
    if (!value) return;
    var chat = mode.value === 'chat';
    history.push(value);
    at = history.length;
    cmd.value = '';
    append((chat ? '# ' : '> ') + value, 'cmd');
    status.textContent = chat ? 'sending...' : 'running...';
    var headers = { 'X-Admin-Console': '1' };
    if (chat) headers['X-Admin-Chat'] = '1';
    fetch('/admin/command', { method: 'POST', headers: headers, body: value }).then(function (r) {
      return r.text().then(function (t) {
        if (!r.ok) throw new Error(t || ('HTTP ' + r.status));
        return t;
      });
    }).then(function (t) {
      if (chat) {
        if (t && t.trim() && t.trim() !== '(no output)') append(t, 'out');
      } else {
        append(t || '(no output)', 'out');
      }
      status.textContent = 'ready';
      setTimeout(pullLog, 250);
    }).catch(function (e) {
      append('error: ' + e.message, 'err');
      status.textContent = 'error';
    });
  }

  document.getElementById('f').addEventListener('submit', function (e) {
    e.preventDefault();
    send();
  });

  cmd.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowUp') {
      if (at > 0) { at--; cmd.value = history[at]; }
      e.preventDefault();
    } else if (e.key === 'ArrowDown') {
      if (at < history.length - 1) { at++; cmd.value = history[at]; }
      else { at = history.length; cmd.value = ''; }
      e.preventDefault();
    }
  });

  mode.addEventListener('change', setMode);
  follow.addEventListener('change', function () { if (follow.checked) pullLog(); });

  setMode();
  append('Connected. Live server log follows; switch to Chat to send messages as [Console].', 'sys');
  pullLog();
  setInterval(function () { if (follow.checked) pullLog(); }, 1500);
})();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;

  if (path === "/admin" || path === "/admin/") {
    if (!requireAdmin(req, res)) return;
    res.writeHead(200, adminHeaders({ "Content-Type": "text/html; charset=utf-8" }));
    res.end(ADMIN_HTML);
    return;
  }

  if (path === "/admin/log") {
    if (!requireAdmin(req, res)) return;
    if (req.method !== "GET") {
      res.writeHead(405, adminHeaders({ "Content-Type": "text/plain; charset=utf-8", "Allow": "GET" }));
      res.end("method not allowed\n");
      return;
    }
    const after = new URL(req.url, "http://localhost").searchParams.get("after") || "0";
    try {
      const result = readLog(after);
      res.writeHead(200, adminHeaders({ "Content-Type": "application/json; charset=utf-8" }));
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, adminHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
      res.end("log error: " + err.message + "\n");
    }
    return;
  }

  if (path === "/admin/command") {
    if (!requireAdmin(req, res)) return;
    if (req.method !== "POST") {
      res.writeHead(405, adminHeaders({ "Content-Type": "text/plain; charset=utf-8", "Allow": "POST" }));
      res.end("method not allowed\n");
      return;
    }
    if (req.headers["x-admin-console"] !== "1") {
      res.writeHead(403, adminHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
      res.end("forbidden\n");
      return;
    }

    let body = "";
    let tooBig = false;
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 4096) {
        tooBig = true;
        req.destroy();
      }
    });
    req.on("end", () => {
      if (tooBig) return;
      let command = body.replace(/[\r\n]+/g, " ").trim();
      const asChat = req.headers["x-admin-chat"] === "1";
      if (asChat && command) {
        command = 'say [Console] ' + command;
      }
      if (!command) {
        res.writeHead(400, adminHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
        res.end("empty command\n");
        return;
      }
      rconExec(command)
        .then((output) => {
          res.writeHead(200, adminHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
          res.end(output || "(no output)\n");
        })
        .catch((err) => {
          res.writeHead(502, adminHeaders({ "Content-Type": "text/plain; charset=utf-8" }));
          res.end("RCON error: " + err.message + "\n");
        });
    });
    req.on("error", () => {});
    return;
  }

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
