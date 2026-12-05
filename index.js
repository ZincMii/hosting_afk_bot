const mineflayer = require("mineflayer");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 80;
const LOG_MAX = 2000;
const logHistory = [];

// ===== LOGGER =====
const _log = console.log.bind(console);
const _err = console.error.bind(console);

function broadcast(msg, type = "info") {
    const entry = { time: new Date().toLocaleTimeString("vi-VN"), msg, type };
    logHistory.push(entry);
    if (logHistory.length > LOG_MAX) logHistory.shift();
    io.emit("log", entry);
}

function fmt(args) {
    return args.map(a => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === "object") { try { return JSON.stringify(a); } catch { return "[Circular]"; } }
        return String(a);
    }).join(" ");
}

console.log = (...args) => { const m = fmt(args); _log(m); broadcast(m, "info"); };
console.error = (...args) => { const m = fmt(args); _err(m); broadcast("❌ " + m, "error"); };

process.on("uncaughtException", err => console.error("UNCAUGHT:", err));
process.on("unhandledRejection", err => console.error("UNHANDLED:", err));

// ===== STATE =====
let currentBot = null;
let isConnected = false;
let isReconnecting = false;
let reconnectCount = 0;
let activeIntervals = [];
let activeTimeouts = [];

function clearAllTimers() {
    activeIntervals.forEach(clearInterval);
    activeTimeouts.forEach(clearTimeout);
    activeIntervals = [];
    activeTimeouts = [];
}

function isDuplicateUsername(reason) {
    const r = String(reason || "").toLowerCase();
    return r.includes("already connected") || r.includes("same username") ||
           r.includes("duplicate login") || r.includes("đã có người") ||
           r.includes("đăng nhập ở nơi khác");
}

function scheduleReconnect(reason) {
    if (isReconnecting) return;
    isReconnecting = true;
    reconnectCount++;
    const delay = isDuplicateUsername(reason) ? 30000 : 10000;
    console.log(`⚠️ Reconnect lần ${reconnectCount} sau ${delay / 1000}s — ${reason || "Unknown"}`);
    const t = setTimeout(() => {
        isReconnecting = false;
        console.log("🔄 Đang reconnect...");
        startBot();
    }, delay);
    activeTimeouts.push(t);
}

// ===== BOT =====
function startBot() {
    clearAllTimers();
    if (currentBot) {
        try { currentBot.quit(); } catch {}
        currentBot = null;
    }

    console.log("🚀 Đang tạo bot...");

    const bot = mineflayer.createBot({
        host: "zincmii.play.hosting",
        username: "Hosting",
        version: "1.21.1",
        hideErrors: true
    });

    currentBot = bot;

    let authSent = false;
    let authDone = false;
    let kickReason = "";

    bot.once("spawn", () => {
        isConnected = true;
        io.emit("status", { connected: true, username: bot.username });
        console.log(`✅ Spawn | ${bot.username} | ${bot.version}`);
    });

    // FIX: gửi đúng N lần, không gửi thêm lần đầu ngoài interval
    function sendRepeated(command, label, times, interval) {
        let count = 0;
        const i = setInterval(() => {
            if (currentBot !== bot) { clearInterval(i); return; }
            count++;
            console.log(`⌨️ ${label} lần ${count}/${times}`);
            bot.chat(command);
            if (count >= times) {
                clearInterval(i);
                console.log(`✅ Hoàn thành ${label}`);
            }
        }, interval);
        activeIntervals.push(i);
    }

    bot.on("message", jsonMsg => {
        const text = jsonMsg.toString();
        const lower = text.toLowerCase();
        console.log("📩 CHAT:", text);

        if (!authSent) {
            if (lower.includes("/register") || lower.includes("đăng ký") || lower.includes("register with")) {
                authSent = true;
                console.log("🔑 Phát hiện REGISTER — chờ 10s...");
                const t = setTimeout(() => {
                    if (currentBot !== bot) return;
                    sendRepeated("/register BotAFK123 BotAFK123", "Register", 3, 3000);
                }, 10000);
                activeTimeouts.push(t);
            } else if (lower.includes("/login") || lower.includes("đăng nhập") ||
                       lower.includes("please login") || lower.includes("hãy đăng nhập")) {
                authSent = true;
                console.log("🔑 Phát hiện LOGIN — chờ 10s...");
                const t = setTimeout(() => {
                    if (currentBot !== bot) return;
                    sendRepeated("/login BotAFK123", "Login", 3, 3000);
                }, 10000);
                activeTimeouts.push(t);
            }
        }

        if (!authDone && (
            lower.includes("thành công") || lower.includes("successfully") ||
            lower.includes("logged in") || lower.includes("authenticated") ||
            lower.includes("welcome")
        )) {
            authDone = true;
            isConnected = true;
            io.emit("status", { connected: true, authenticated: true, username: bot.username });
            console.log("✅ Xác thực thành công — bot đứng im");
        }
    });

    // Debug heartbeat
    const iDebug = setInterval(() => {
        if (currentBot !== bot) return;
        const ping = bot.player?.ping ?? "?";
        const pos = bot.entity?.position;
        const posStr = pos ? `${pos.x.toFixed(1)} ${pos.y.toFixed(1)} ${pos.z.toFixed(1)}` : "?";
        console.log(`💓 Ping=${ping} | XYZ=${posStr}`);
        io.emit("status", {
            connected: isConnected,
            ping,
            pos: pos ? { x: pos.x.toFixed(1), y: pos.y.toFixed(1), z: pos.z.toFixed(1) } : null
        });
    }, 30000);
    activeIntervals.push(iDebug);

    bot.on("kicked", reason => {
        kickReason = typeof reason === "object" ? JSON.stringify(reason) : String(reason);
        console.log("🚫 Bị kick:", kickReason);
        io.emit("status", { connected: false });
    });

    bot.on("end", reason => {
        console.log("🔌 Kết nối đóng");
        isConnected = false;
        currentBot = null;
        clearAllTimers();
        io.emit("status", { connected: false });
        scheduleReconnect(kickReason || reason || "Unknown");
    });

    bot.on("error", err => {
        if (err.code === "ECONNREFUSED") console.error("Server từ chối kết nối");
        else console.error("BOT ERROR:", err);
    });
}

// ===== ROUTES =====
app.use(express.json());

app.get("/", (req, res) => res.send(HTML));

// REST endpoint để gửi lệnh — dùng từ UI hoặc external
app.post("/cmd", (req, res) => {
    const { command } = req.body || {};
    if (!command || typeof command !== "string") return res.status(400).json({ error: "Missing command" });
    if (!currentBot || !isConnected) return res.status(503).json({ error: "Bot offline" });
    const trimmed = command.trim();
    console.log(`🖥️ UI CMD: ${trimmed}`);
    currentBot.chat(trimmed);
    res.json({ ok: true });
});

app.post("/reconnect", (req, res) => {
    console.log("🔄 Manual reconnect từ UI");
    isReconnecting = false;
    startBot();
    res.json({ ok: true });
});

// ===== SOCKET =====
io.on("connection", socket => {
    console.log("🖥️ Web client connected");
    socket.emit("history", logHistory);
    socket.emit("status", { connected: isConnected });

    socket.on("cmd", command => {
        if (!currentBot || !isConnected) {
            socket.emit("log", { time: new Date().toLocaleTimeString("vi-VN"), msg: "❌ Bot đang offline", type: "error" });
            return;
        }
        const trimmed = String(command || "").trim();
        if (!trimmed) return;
        console.log(`🖥️ UI CMD: ${trimmed}`);
        currentBot.chat(trimmed);
    });

    socket.on("reconnect_bot", () => {
        console.log("🔄 Manual reconnect từ UI");
        isReconnecting = false;
        startBot();
    });
});

// ===== HTML =====
const HTML = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<title>Bot Monitor</title>
<script src="/socket.io/socket.io.js"></script>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0a0a0f;color:#e0e0e0;font-family:'Courier New',monospace;min-height:100vh;display:flex;flex-direction:column;align-items:center;overflow-x:hidden}
body::before{content:'';position:fixed;top:0;left:0;width:100%;height:100%;background-image:linear-gradient(rgba(0,255,150,0.03) 1px,transparent 1px),linear-gradient(90deg,rgba(0,255,150,0.03) 1px,transparent 1px);background-size:40px 40px;animation:gridMove 20s linear infinite;pointer-events:none;z-index:0}
@keyframes gridMove{0%{background-position:0 0}100%{background-position:40px 40px}}
.hero{position:relative;z-index:1;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:50px 20px 20px;text-align:center}
.pulse-ring{position:relative;width:100px;height:100px;margin-bottom:24px}
.pulse-ring::before,.pulse-ring::after{content:'';position:absolute;inset:0;border-radius:50%;border:2px solid #00ff96;animation:pulseRing 2s ease-out infinite}
.pulse-ring::after{animation-delay:1s}
@keyframes pulseRing{0%{transform:scale(.8);opacity:1}100%{transform:scale(1.8);opacity:0}}
.pulse-dot{position:absolute;inset:25px;border-radius:50%;animation:pulseDot 2s ease-in-out infinite;box-shadow:0 0 30px #00ff9688}
.pulse-dot.online{background:radial-gradient(circle,#00ff96,#00cc77)}
.pulse-dot.offline{background:radial-gradient(circle,#ff4444,#cc2222);box-shadow:0 0 30px #ff444488}
@keyframes pulseDot{0%,100%{transform:scale(1)}50%{transform:scale(1.1)}}
.status-title{font-size:clamp(1.5rem,4vw,2.5rem);font-weight:700;letter-spacing:2px;background:linear-gradient(90deg,#00ff96,#00ccff,#00ff96);background-size:200% auto;-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;animation:shimmer 3s linear infinite;text-transform:uppercase}
@keyframes shimmer{0%{background-position:0% center}100%{background-position:200% center}}
.status-sub{margin-top:8px;font-size:.8rem;color:#00ff9688;letter-spacing:4px;text-transform:uppercase}
.stats{display:flex;gap:16px;margin-top:24px;z-index:1;position:relative;flex-wrap:wrap;justify-content:center}
.stat-box{background:rgba(0,255,150,.05);border:1px solid rgba(0,255,150,.15);border-radius:10px;padding:10px 18px;text-align:center;min-width:90px}
.stat-label{font-size:.6rem;color:#00ff9666;letter-spacing:2px;text-transform:uppercase}
.stat-value{font-size:1rem;color:#00ff96;margin-top:4px}
.control-wrap{position:relative;z-index:1;width:100%;max-width:900px;margin:24px auto 0;padding:0 20px}
.control-header{display:flex;align-items:center;gap:10px;background:#111118;border:1px solid rgba(0,255,150,.2);border-bottom:none;border-radius:10px 10px 0 0;padding:10px 16px}
.control-body{background:#0d0d14;border:1px solid rgba(0,255,150,.2);border-radius:0 0 10px 10px;padding:12px 16px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.cmd-input{flex:1;min-width:200px;background:#111118;border:1px solid rgba(0,255,150,.3);border-radius:6px;padding:8px 12px;color:#00ff96;font-family:'Courier New',monospace;font-size:.85rem;outline:none}
.cmd-input:focus{border-color:#00ff96}
.cmd-input::placeholder{color:#00ff9644}
.btn{padding:8px 16px;border:none;border-radius:6px;font-family:'Courier New',monospace;font-size:.8rem;cursor:pointer;transition:all .2s;letter-spacing:1px}
.btn-send{background:rgba(0,255,150,.15);color:#00ff96;border:1px solid rgba(0,255,150,.4)}
.btn-send:hover{background:rgba(0,255,150,.3)}
.btn-reconnect{background:rgba(255,180,0,.1);color:#febc2e;border:1px solid rgba(255,180,0,.3)}
.btn-reconnect:hover{background:rgba(255,180,0,.2)}
.btn:disabled{opacity:.4;cursor:not-allowed}
.quick-cmds{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;width:100%}
.quick-btn{padding:4px 10px;border-radius:4px;font-size:.7rem;cursor:pointer;background:rgba(0,204,255,.08);color:#00ccff;border:1px solid rgba(0,204,255,.2);font-family:'Courier New',monospace;transition:all .2s}
.quick-btn:hover{background:rgba(0,204,255,.2)}
.console-wrap{position:relative;z-index:1;width:100%;max-width:900px;margin:16px auto 40px;padding:0 20px}
.console-header{display:flex;align-items:center;gap:10px;background:#111118;border:1px solid rgba(0,255,150,.2);border-bottom:none;border-radius:10px 10px 0 0;padding:10px 16px}
.console-dot{width:12px;height:12px;border-radius:50%}
.console-dot.red{background:#ff5f57}
.console-dot.yellow{background:#febc2e}
.console-dot.green{background:#28c840}
.console-title{font-size:.75rem;color:#888;margin-left:6px;letter-spacing:1px}
.console-actions{margin-left:auto;display:flex;gap:8px}
.con-btn{background:none;border:1px solid rgba(0,255,150,.2);color:#00ff9666;border-radius:4px;padding:2px 8px;font-size:.65rem;cursor:pointer;font-family:'Courier New',monospace}
.con-btn:hover{color:#00ff96;border-color:rgba(0,255,150,.5)}
#console{background:#0d0d14;border:1px solid rgba(0,255,150,.2);border-radius:0 0 10px 10px;padding:16px;height:340px;overflow-y:auto;font-size:.8rem;line-height:1.7;scrollbar-width:thin;scrollbar-color:#00ff9633 transparent}
#console::-webkit-scrollbar{width:5px}
#console::-webkit-scrollbar-thumb{background:#00ff9444;border-radius:4px}
.log-line{display:flex;gap:10px;padding:1px 0;animation:fadeIn .3s ease}
@keyframes fadeIn{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
.log-time{color:#444;flex-shrink:0;font-size:.72rem;padding-top:1px}
.log-msg{color:#b0ffcc;word-break:break-all}
.log-msg.error{color:#ff6b6b}
</style>
</head>
<body>
<div class="hero">
  <div class="pulse-ring"><div class="pulse-dot online" id="dot"></div></div>
  <div class="status-title" id="status-title">Bot Monitor</div>
  <div class="status-sub" id="status-sub">● CONNECTING... ●</div>
</div>
<div class="stats">
  <div class="stat-box"><div class="stat-label">Uptime</div><div class="stat-value" id="uptime">00:00:00</div></div>
  <div class="stat-box"><div class="stat-label">Logs</div><div class="stat-value" id="log-count">0</div></div>
  <div class="stat-box"><div class="stat-label">Ping</div><div class="stat-value" id="ping">—</div></div>
  <div class="stat-box"><div class="stat-label">XYZ</div><div class="stat-value" id="pos" style="font-size:.7rem;padding-top:4px">—</div></div>
  <div class="stat-box"><div class="stat-label">Server</div><div class="stat-value" style="font-size:.7rem;padding-top:4px">zincmii</div></div>
</div>
<div class="control-wrap">
  <div class="control-header">
    <div class="console-dot red"></div>
    <div class="console-dot yellow"></div>
    <div class="console-dot green"></div>
    <span class="console-title">BOT CONTROL</span>
  </div>
  <div class="control-body">
    <input class="cmd-input" id="cmd-input" placeholder="/say hello | /tp ... | bất kỳ lệnh nào" autocomplete="off"/>
    <button class="btn btn-send" id="btn-send" onclick="sendCmd()">▶ GỬI</button>
    <button class="btn btn-reconnect" onclick="manualReconnect()">↺ RECONNECT</button>
    <div class="quick-cmds">
      <span style="font-size:.65rem;color:#444;align-self:center">QUICK:</span>
      <button class="quick-btn" onclick="setCmd('/list')">/list</button>
      <button class="quick-btn" onclick="setCmd('/spawn')">/spawn</button>
      <button class="quick-btn" onclick="setCmd('/tpa ')">/tpa</button>
      <button class="quick-btn" onclick="setCmd('/home')">/home</button>
      <button class="quick-btn" onclick="setCmd('/afk')">/afk</button>
    </div>
  </div>
</div>
<div class="console-wrap">
  <div class="console-header">
    <div class="console-dot red"></div>
    <div class="console-dot yellow"></div>
    <div class="console-dot green"></div>
    <span class="console-title">CONSOLE OUTPUT</span>
    <div class="console-actions">
      <button class="con-btn" onclick="toggleAutoScroll()">AUTO-SCROLL: <span id="as-label">ON</span></button>
      <button class="con-btn" onclick="clearConsole()">CLEAR</button>
    </div>
  </div>
  <div id="console"></div>
</div>
<script>
const socket = io();
const consoleEl = document.getElementById("console");
const logCountEl = document.getElementById("log-count");
const uptimeEl = document.getElementById("uptime");
const pingEl = document.getElementById("ping");
const posEl = document.getElementById("pos");
const dotEl = document.getElementById("dot");
const titleEl = document.getElementById("status-title");
const subEl = document.getElementById("status-sub");
const cmdInput = document.getElementById("cmd-input");

let logCount = 0;
let autoScroll = true;
const startTime = Date.now();

setInterval(() => {
  const e = Math.floor((Date.now() - startTime) / 1000);
  const h = String(Math.floor(e / 3600)).padStart(2,"0");
  const m = String(Math.floor((e % 3600) / 60)).padStart(2,"0");
  const s = String(e % 60).padStart(2,"0");
  uptimeEl.textContent = h+":"+m+":"+s;
}, 1000);

function toggleAutoScroll() {
  autoScroll = !autoScroll;
  document.getElementById("as-label").textContent = autoScroll ? "ON" : "OFF";
}
function clearConsole() { consoleEl.innerHTML = ""; logCount = 0; logCountEl.textContent = 0; }
function setCmd(cmd) { cmdInput.value = cmd; cmdInput.focus(); }

function sendCmd() {
  const v = cmdInput.value.trim();
  if (!v) return;
  socket.emit("cmd", v);
  cmdInput.value = "";
  cmdInput.focus();
}

cmdInput.addEventListener("keydown", e => { if (e.key === "Enter") sendCmd(); });

function manualReconnect() {
  if (!confirm("Reconnect bot?")) return;
  socket.emit("reconnect_bot");
}

socket.on("status", data => {
  if (data.connected !== undefined) {
    const on = data.connected;
    dotEl.className = "pulse-dot " + (on ? "online" : "offline");
    titleEl.textContent = on ? "Bot Online" : "Bot Offline";
    subEl.textContent = on ? "● ONLINE ● RUNNING ●" : "● OFFLINE ● RECONNECTING... ●";
    document.getElementById("btn-send").disabled = !on;
  }
  if (data.ping !== undefined) pingEl.textContent = data.ping + "ms";
  if (data.pos) posEl.textContent = data.pos.x + " " + data.pos.y + " " + data.pos.z;
});

function colorize(msg) {
  const map = { "✅":"tag-ok","📩":"tag-chat","⚠️":"tag-warn","🔑":"tag-ok","🔄":"tag-warn","🚫":"tag-err","💓":"tag-ok" };
  const span = document.createElement("span");
  span.className = "log-msg";
  span.textContent = msg;
  return span.outerHTML;
}

function addLine(data, animate) {
  const line = document.createElement("div");
  line.className = "log-line";
  const time = document.createElement("span");
  time.className = "log-time";
  time.textContent = data.time;
  const msg = document.createElement("span");
  msg.className = "log-msg" + (data.type === "error" ? " error" : "");
  msg.textContent = data.msg;
  line.appendChild(time);
  line.appendChild(msg);
  consoleEl.appendChild(line);
  if (autoScroll) consoleEl.scrollTop = consoleEl.scrollHeight;
}

socket.on("history", history => {
  consoleEl.innerHTML = "";
  logCount = 0;
  history.forEach(e => { addLine(e, false); logCount++; });
  logCountEl.textContent = logCount;
  if (autoScroll) consoleEl.scrollTop = consoleEl.scrollHeight;
});

socket.on("log", data => {
  logCount++;
  logCountEl.textContent = logCount;
  addLine(data, true);
});
</script>
</body>
</html>`;

// ===== START =====
server.listen(PORT, () => {
    _log(`🌐 Monitor: http://localhost:${PORT}`);
    startBot();
});