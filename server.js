const express = require("express");
const qrcode = require("qrcode");
const path = require("path");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require("@whiskeysockets/baileys");
const pino = require("pino");

const PORT = process.env.PORT || 3000;
const AUTH_DIR = path.join(__dirname, "auth");
const MAX_CHATS = 30;
const MAX_MESSAGES = 25;

// jid -> { name, messages: [{ fromMe, text, ts }], lastTs }
const chats = new Map();
let currentQR = null;
let connectionStatus = "starting";
let sock = null;

function chatName(jid, pushName) {
  const existing = chats.get(jid);
  if (pushName) return pushName;
  if (existing && existing.name) return existing.name;
  return jid.split("@")[0];
}

function extractText(msg) {
  const m = msg.message;
  if (!m) return null;
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    (m.imageMessage ? "[image]" : null) ||
    (m.videoMessage ? "[video]" : null) ||
    (m.audioMessage ? "[audio]" : null) ||
    (m.documentMessage ? "[document]" : null) ||
    (m.stickerMessage ? "[sticker]" : null) ||
    null
  );
}

function recordMessage(jid, pushName, fromMe, text, ts) {
  if (!chats.has(jid)) {
    chats.set(jid, { name: chatName(jid, pushName), messages: [], lastTs: 0 });
  }
  const c = chats.get(jid);
  if (pushName) c.name = pushName;
  c.messages.push({ fromMe, text: text || "(unsupported message)", ts });
  if (c.messages.length > MAX_MESSAGES) c.messages.shift();
  c.lastTs = ts;
}

async function startSock() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Palm Sync Bridge", "Chrome", "1.0"],
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      currentQR = qr;
      connectionStatus = "qr";
      console.log("New QR code available at /qr");
    }
    if (connection === "open") {
      connectionStatus = "connected";
      currentQR = null;
      console.log("WhatsApp connected.");
    }
    if (connection === "close") {
      connectionStatus = "disconnected";
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log("Connection closed.", statusCode, "reconnect:", shouldReconnect);
      if (shouldReconnect) {
        setTimeout(startSock, 2000);
      } else {
        console.log("Logged out. Delete the auth/ folder and restart to re-pair.");
      }
    }
  });

  sock.ev.on("messages.upsert", ({ messages }) => {
    for (const msg of messages) {
      if (!msg.message) continue;
      const jid = msg.key.remoteJid;
      if (!jid || jid === "status@broadcast") continue;
      const text = extractText(msg);
      const ts = Number(msg.messageTimestamp) * 1000 || Date.now();
      recordMessage(jid, msg.pushName, !!msg.key.fromMe, text, ts);
    }
  });

  sock.ev.on("chats.upsert", (newChats) => {
    for (const c of newChats) {
      if (!chats.has(c.id)) {
        chats.set(c.id, { name: c.name || c.id.split("@")[0], messages: [], lastTs: 0 });
      } else if (c.name) {
        chats.get(c.id).name = c.name;
      }
    }
  });
}

startSock().catch((err) => {
  console.error("Failed to start WhatsApp socket:", err);
});

// ---- Minimal HTML for old browsers (Palm OS Blazer) ----

const app = express();
app.use(express.urlencoded({ extended: false }));

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function page(title, body) {
  return `<html><head><title>${escapeHtml(title)}</title></head><body>${body}</body></html>`;
}

app.get("/", (req, res) => {
  if (connectionStatus !== "connected") {
    res.send(
      page(
        "WA Bridge",
        `<b>Status: ${escapeHtml(connectionStatus)}</b><br>` +
          (connectionStatus === "qr"
            ? `<a href="/qr">Scan QR to pair</a>`
            : `Waiting...`) +
          `<br><a href="/">refresh</a>`
      )
    );
    return;
  }

  const sorted = [...chats.entries()]
    .filter(([jid]) => jid.endsWith("@s.whatsapp.net") || jid.endsWith("@g.us"))
    .sort((a, b) => b[1].lastTs - a[1].lastTs)
    .slice(0, MAX_CHATS);

  let rows = sorted
    .map(([jid, c]) => {
      const last = c.messages[c.messages.length - 1];
      const preview = last ? escapeHtml(last.text).slice(0, 40) : "";
      return `<tr><td><a href="/chat/${encodeURIComponent(jid)}">${escapeHtml(
        c.name
      )}</a></td><td><font size=1>${preview}</font></td></tr>`;
    })
    .join("\n");

  res.send(
    page(
      "WhatsApp",
      `<b>WhatsApp</b> (connected)<br>` +
        `<table border=1 cellpadding=2 width=100%>${rows}</table>` +
        `<br><a href="/">refresh</a>`
    )
  );
});

app.get("/qr", async (req, res) => {
  if (!currentQR) {
    res.send(page("QR", `No QR available. <a href="/">back</a>`));
    return;
  }
  const dataUrl = await qrcode.toDataURL(currentQR);
  res.send(
    page(
      "Pair WhatsApp",
      `<b>Scan with WhatsApp &gt; Linked Devices</b><br><img src="${dataUrl}"><br><a href="/qr">refresh</a>`
    )
  );
});

app.get("/chat/:jid", (req, res) => {
  const jid = req.params.jid;
  const c = chats.get(jid);
  if (!c) {
    res.send(page("Not found", `Chat not found. <a href="/">back</a>`));
    return;
  }
  const msgs = c.messages
    .map((m) => {
      const who = m.fromMe ? "Me" : escapeHtml(c.name);
      return `<font size=1><b>${who}:</b> ${escapeHtml(m.text)}</font><br>`;
    })
    .join("\n");

  res.send(
    page(
      c.name,
      `<b>${escapeHtml(c.name)}</b><br>` +
        msgs +
        `<hr><form method=POST action="/send">` +
        `<input type=hidden name=jid value="${escapeHtml(jid)}">` +
        `<input type=text name=text size=20>` +
        `<input type=submit value=Send>` +
        `</form>` +
        `<a href="/chat/${encodeURIComponent(jid)}">refresh</a> | <a href="/">back</a>`
    )
  );
});

app.post("/send", async (req, res) => {
  const { jid, text } = req.body;
  if (!jid || !text || connectionStatus !== "connected") {
    res.redirect("/");
    return;
  }
  try {
    await sock.sendMessage(jid, { text });
    recordMessage(jid, null, true, text, Date.now());
  } catch (err) {
    console.error("Send failed:", err);
  }
  res.redirect(`/chat/${encodeURIComponent(jid)}`);
});

app.listen(PORT, () => {
  console.log(`Bridge HTTP server listening on http://localhost:${PORT}`);
});
