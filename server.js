const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HOST_PIN = String(process.env.HOST_PIN || '1234').trim();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || '/').split('?')[0];
  const targetFile = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '');

  const candidates = [
    path.join(__dirname, 'public', targetFile),
    path.join(__dirname, targetFile)
  ];

  const existingPath = candidates.find(
    (p) => fs.existsSync(p) && fs.statSync(p).isFile()
  );

  if (!existingPath) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('File non trovato');
    return;
  }

  fs.readFile(existingPath, (err, content) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Errore lettura file');
      return;
    }
    const ext = path.extname(existingPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream'
    });
    res.end(content);
  });
});

const wss = new WebSocketServer({ server });

const state = {
  phase: 'lobby', // 'lobby' | 'playing'
  hostName: null,
  players: [], // { id, name, hand, connected, isBot, disconnectTimer, ws }
  turnIndex: 0
};

const bannedNames = new Set();

function normalizeName(name) {
  return String(name || '').trim();
}

function ensureHost() {
  if (!state.players.length) {
    state.hostName = null;
    return;
  }
  const currentHost = state.players.find((p) => p.name === state.hostName && !p.isBot);
  if (!currentHost) {
    const nextHuman = state.players.find((p) => !p.isBot);
    state.hostName = nextHuman ? nextHuman.name : state.players[0].name;
  }
}

function fixTurnIndex() {
  if (!state.players.length) {
    state.turnIndex = 0;
    return;
  }
  state.turnIndex = state.turnIndex % state.players.length;
  let checked = 0;
  while (checked < state.players.length && !state.players[state.turnIndex].connected) {
    state.turnIndex = (state.turnIndex + 1) % state.players.length;
    checked++;
  }
}

function isAuthorizedHost(ws, currentPlayer) {
  return Boolean(
    (ws && ws.isAdminHost) ||
    (currentPlayer && state.hostName && currentPlayer.name === state.hostName)
  );
}

function broadcastState() {
  ensureHost();
  fixTurnIndex();

  const publicPlayers = state.players.map((p) => ({
    id: p.id,
    name: p.name,
    cardsCount: Array.isArray(p.hand) ? p.hand.length : 0,
    connected: p.connected,
    isBot: !!p.isBot,
    isHost: p.name === state.hostName
  }));

  const payload = JSON.stringify({
    type: 'state',
    state: {
      phase: state.phase,
      hostName: state.hostName,
      turnIndex: state.turnIndex,
      players: publicPlayers
    }
  });

  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(payload);
  });
}

function broadcastAdminState() {
  const payload = JSON.stringify({
    type: 'admin_state',
    hostName: state.hostName,
    bannedNames: Array.from(bannedNames)
  });

  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(payload);
  });
}

function sendPrivateHand(ws, player) {
  if (ws && ws.readyState === 1 && player) {
    ws.send(JSON.stringify({
      type: 'hand',
      hand: player.hand || []
    }));
  }
}

function resetToLobby() {
  state.phase = 'lobby';
  state.turnIndex = 0;
  state.players.forEach((p) => {
    p.hand = [];
  });
  state.players = state.players.filter((p) => p.connected || p.isBot);
  ensureHost();
  broadcastState();
  broadcastAdminState();
}

wss.on('connection', (ws) => {
  ws.isAdminHost = false;
  let currentPlayer = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'claim_host') {
      const ok = String(msg.pin || '').trim() === HOST_PIN;
      if (ok) {
        wss.clients.forEach((client) => {
          client.isAdminHost = (client === ws);
          if (client.readyState === 1) {
            client.send(JSON.stringify({ type: 'host_status', isHost: client === ws }));
          }
        });
        if (currentPlayer) {
          state.hostName = currentPlayer.name;
        }
      } else {
        ws.isAdminHost = false;
        ws.send(JSON.stringify({ type: 'host_status', isHost: false }));
      }
      broadcastState();
      broadcastAdminState();
      return;
    }

    if (msg.type === 'join') {
      const name = normalizeName(msg.name);
      if (!name) return;

      const lower = name.toLowerCase();
      if (bannedNames.has(lower) && !ws.isAdminHost) {
        ws.send(JSON.stringify({
          type: 'blocked_rejoin',
          message: "Sei stato rimosso dall'host. Chiedi la riammissione."
        }));
        return;
      }

      const existing = state.players.find((p) => p.name.toLowerCase() === lower);
      if (existing) {
        if (existing.disconnectTimer) {
          clearTimeout(existing.disconnectTimer);
          existing.disconnectTimer = null;
        }
        existing.connected = true;
        existing.ws = ws;
        currentPlayer = existing;
      } else {
        currentPlayer = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name,
          hand: [],
          connected: true,
          isBot: false,
          disconnectTimer: null,
          ws
        };
        state.players.push(currentPlayer);
        if (!state.hostName) state.hostName = name;
      }

      ws.send(JSON.stringify({
        type: 'joined',
        playerId: currentPlayer.id,
        name: currentPlayer.name,
        isHost: isAuthorizedHost(ws, currentPlayer)
      }));
      sendPrivateHand(ws, currentPlayer);
      broadcastState();
      broadcastAdminState();
      return;
    }

    if (!currentPlayer && !ws.isAdminHost) return;

    if (msg.type === 'kick' && isAuthorizedHost(ws, currentPlayer)) {
      const idx = state.players.findIndex(
        (p) => p.id === msg.targetId || p.name === msg.targetName
      );
      if (idx !== -1) {
        const target = state.players[idx];
        const cleanTargetName = normalizeName(target.name).toLowerCase();
        if (cleanTargetName) bannedNames.add(cleanTargetName);
        if (target.disconnectTimer) clearTimeout(target.disconnectTimer);
        if (target.ws && target.ws.readyState === 1) {
          target.ws.send(JSON.stringify({ type: 'kicked' }));
        }
        state.players.splice(idx, 1);
        if (idx < state.turnIndex) state.turnIndex = Math.max(0, state.turnIndex - 1);
        broadcastState();
        broadcastAdminState();
      }
      return;
    }

    if (msg.type === 'allow_rejoin' && isAuthorizedHost(ws, currentPlayer)) {
      const targetName = normalizeName(msg.name).toLowerCase();
      bannedNames.delete(targetName);
      broadcastState();
      broadcastAdminState();
      return;
    }

    if (msg.type === 'reset_lobby' && isAuthorizedHost(ws, currentPlayer)) {
      resetToLobby();
      return;
    }

    if (msg.type === 'force_next_turn' && isAuthorizedHost(ws, currentPlayer)) {
      state.turnIndex = (state.turnIndex + 1) % Math.max(1, state.players.length);
      broadcastState();
      return;
    }

    if (msg.type === 'add_bot' && isAuthorizedHost(ws, currentPlayer)) {
      const botCount = state.players.filter((p) => p.isBot).length + 1;
      state.players.push({
        id: `bot-${Date.now()}-${botCount}`,
        name: `Bot ${botCount}`,
        hand: [],
        connected: true,
        isBot: true,
        disconnectTimer: null,
        ws: null
      });
      broadcastState();
      return;
    }

    if (msg.type === 'start' && isAuthorizedHost(ws, currentPlayer)) {
      if (state.players.length >= 3) {
        state.phase = 'playing';
        state.turnIndex = 0;
        broadcastState();
      }
    }
  });

  ws.on('close', () => {
    if (!currentPlayer) return;
    currentPlayer.connected = false;
    currentPlayer.ws = null;

    currentPlayer.disconnectTimer = setTimeout(() => {
      const idx = state.players.findIndex((p) => p.id === currentPlayer.id);
      if (idx !== -1 && !state.players[idx].connected) {
        state.players.splice(idx, 1);
        if (idx < state.turnIndex) state.turnIndex = Math.max(0, state.turnIndex - 1);
        broadcastState();
        broadcastAdminState();
      }
    }, 120000);

    broadcastState();
  });
});

server.listen(PORT, () => {
  console.log(`Server Dubito in ascolto sulla porta ${PORT}`);
});
