const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers
} = require('@whiskeysockets/baileys');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const sessionsStore = new Map();
const credsStore = new Map();

async function startPairing(phoneNumber, jobId) {
  const cleanPhone = phoneNumber.replace(/[^0-9]/g, '');
  const tempDir = path.join(__dirname, 'temp_auth', jobId);
  fs.mkdirSync(tempDir, { recursive: true });

  sessionsStore.set(jobId, { status: 'starting', code: null, sessionId: null, error: null });

  try {
    const { state, saveCreds } = await useMultiFileAuthState(tempDir);
    const { version } = await fetchLatestBaileysVersion();
    console.log(`[${jobId}] Using WA version:`, version);

    const sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.ubuntu('Chrome'),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    });

    sock.ev.on('creds.update', saveCreds);

    let codeRequested = false;

    const triggerPairing = async () => {
      if (codeRequested || sock.authState.creds.registered) return;
      codeRequested = true;
      try {
        await new Promise((r) => setTimeout(r, 2000));
        const code = await sock.requestPairingCode(cleanPhone);
        console.log(`[${jobId}] Pairing code generated:`, code);
        const current = sessionsStore.get(jobId) || {};
        sessionsStore.set(jobId, { ...current, status: 'code_ready', code });
      } catch (err) {
        console.error(`[${jobId}] requestPairingCode error:`, err.message);
        sessionsStore.set(jobId, {
          status: 'error',
          code: null,
          sessionId: null,
          error: err.message
        });
      }
    };

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log(`[${jobId}] connection.update:`, connection, statusCode || '');

      if ((qr || connection === 'connecting') && !codeRequested) {
        triggerPairing();
      }

      if (connection === 'open') {
        console.log(`[${jobId}] Connected to WhatsApp!`);
        const credsPath = path.join(tempDir, 'creds.json');
        if (fs.existsSync(credsPath)) {
          const credsRaw = fs.readFileSync(credsPath, 'utf8');
          const sessionKey = crypto.randomBytes(16).toString('hex');
          const sessionId = `RFK~${sessionKey}`;

          credsStore.set(sessionKey, credsRaw);
      try {
        const pathMod = require("path");
        const sessionsDir = pathMod.join(__dirname, "saved_sessions");
        fs.mkdirSync(sessionsDir, { recursive: true });
        fs.writeFileSync(pathMod.join(sessionsDir, sessionKey + ".json"), credsRaw);
        fs.writeFileSync(pathMod.join(sessionsDir, "latest.json"), JSON.stringify({ sessionId, credsRaw }));
      } catch (_) {}
      try {
        const sessionsDir = require("path").join(__dirname, "saved_sessions");
        fs.mkdirSync(sessionsDir, { recursive: true });
        fs.writeFileSync(require("path").join(sessionsDir, sessionKey + ".json"), credsRaw);
      } catch (_) {}

          sessionsStore.set(jobId, {
            status: 'connected',
            code: null,
            sessionId,
            credsJson: credsRaw,
            error: null
          });
        }

        // Socket kept open after connection
      } else if (connection === 'close') {
        const current = sessionsStore.get(jobId);

        if (current && current.status === 'connected') {
          try {
            fs.rmSync(tempDir, { recursive: true, force: true });
          } catch (_) {}
          return;
        }

        if (statusCode === DisconnectReason.loggedOut) {
          try {
            fs.rmSync(tempDir, { recursive: true, force: true });
          } catch (_) {}
          sessionsStore.set(jobId, {
            status: 'error',
            code: null,
            sessionId: null,
            error: 'Logged out / pairing rejected by WhatsApp'
          });
        } else if (statusCode === DisconnectReason.restartRequired || statusCode === 515 || statusCode === 428) {
          console.log(`[${jobId}] Restart required (${statusCode}), reconnecting...`);
          startPairing(cleanPhone, jobId);
        } else {
          try {
            fs.rmSync(tempDir, { recursive: true, force: true });
          } catch (_) {}
          sessionsStore.set(jobId, {
            status: 'error',
            code: null,
            sessionId: null,
            error: `Connection Closed (code: ${statusCode || 'unknown'})`
          });
        }
      }
    });
  } catch (err) {
    console.error(`[${jobId}] Fatal error:`, err.message);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
    sessionsStore.set(jobId, {
      status: 'error',
      code: null,
      sessionId: null,
      error: err.message
    });
  }
}

app.post('/api/pair', async (req, res) => {
  const { phone } = req.body || {};
  const cleanPhone = String(phone || '').replace(/[^0-9]/g, '');
  if (!cleanPhone || cleanPhone.length < 10) {
    return res.status(400).json({ error: 'ശരിയായ WhatsApp നമ്പർ നൽകുക (ഉദാ: 919876543210).' });
  }

  const jobId = crypto.randomBytes(8).toString('hex');
  startPairing(cleanPhone, jobId);
  return res.json({ jobId });
});

app.get('/api/status/:jobId', (req, res) => {
  const item = sessionsStore.get(req.params.jobId);
  if (!item) {
    return res.status(404).json({ error: 'Session job കണ്ടെത്താനായില്ല.' });
  }
  return res.json({
    status: item.status,
    code: item.code,
    sessionId: item.sessionId,
    error: item.error
  });
});

app.get('/session/:id', (req, res) => {
  const rawId = String(req.params.id || '').replace(/^RFK~/i, '');
  let credsRaw = credsStore.get(rawId);
  if (!credsRaw) {
    try {
      const diskFile = require("path").join(__dirname, "saved_sessions", rawId + ".json");
      if (fs.existsSync(diskFile)) credsRaw = fs.readFileSync(diskFile, "utf8");
    } catch (_) {}
  }
  if (!credsRaw) {
    return res.status(404).json({ error: 'Session not found or expired' });
  }
  res.setHeader('Content-Type', 'application/json');
  return res.send(credsRaw);
});

app.get("/latest-session", (req, res) => {
  try {
    const pathMod = require("path");
    const latestFile = pathMod.join(__dirname, "saved_sessions", "latest.json");
    if (!fs.existsSync(latestFile)) {
      return res.status(404).json({ error: "No active session yet" });
    }
    const data = JSON.parse(fs.readFileSync(latestFile, "utf8"));
    res.setHeader("Content-Type", "application/json");
    return res.send(data.credsRaw);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`RFK Pair Website running on http://localhost:${PORT}`);
});
