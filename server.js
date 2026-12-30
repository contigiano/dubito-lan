const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const HOST_PIN = String(process.env.HOST_PIN || '1234').trim();
const DOUBT_WINDOW_MS = 6000;

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = ['♠', '♥', '♦', '♣'];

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
  if (cleanUrl === '/info') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ url: `http://${req.headers.host || 'localhost'}` }));
    return;
  }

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
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

const state = {
  phase: 'lobby', // 'lobby' | 'playing' | 'doubt_window' | 'reveal' | 'ended'
  hostName: null,
  players: [], // { id, name, hand, connected, isBot, disconnectTimer, ws }
  turnIndex: 0,
  pile: [],
  currentRank: 'A',
  lastPlay: null,
  playAnim: null,
  doubtBanner: null,
  doubtResult: null,
  doubtDeadline: null,
  winner: null,
  log: '',
  settings: { deckMode: 'auto', rankMode: 'doubt', discardPoker: true }
};

const bannedNames = new Set();
let doubtTimer = null;
let revealTimer = null;
let botTimer = null;

function normalizeName(name) {
  return String(name || '').trim();
}

function buildDeck(decksCount = 1) {
  const deck = [];
  for (let d = 0; d < decksCount; d++) {
    for (const rank of RANKS) {
      for (const suit of SUITS) {
        deck.push({ id: `${d}-${rank}-${suit}-${Math.random().toString(36).slice(2, 6)}`, rank, suit });
      }
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function discardPokersIfEnabled(player) {
  if (!state.settings.discardPoker || !Array.isArray(player.hand)) return [];
  const byRank = {};
  for (const c of player.hand) {
    byRank[c.rank] = (byRank[c.rank] || 0) + 1;
  }
  const pokerRanks = Object.keys(byRank).filter((r) => byRank[r] >= 4);
  if (!pokerRanks.length) return [];

  const discardedGroups = [];
  const keep = [];
  const counts = {};

  for (const c of player.hand) {
    counts[c.rank] = (counts[c.rank] || 0) + 1;
    if (pokerRanks.includes(c.rank) && counts[c.rank] <= 4) {
      let grp = discardedGroups.find((g) => g.rank === c.rank);
      if (!grp) {
        grp = { rank: c.rank, count: 0, cards: [] };
        discardedGroups.push(grp);
      }
      grp.count++;
      grp.cards.push(c);
    } else {
      keep.push(c);
    }
  }
  player.hand = keep;
  return discardedGroups;
}

function notifyPokerDiscards(player, groups) {
  if (!groups || !groups.length) return;
  groups.forEach((g) => {
    const payload = JSON.stringify({
      type: 'poker_discard',
      playerId: player.id,
      playerName: player.name,
      rank: g.rank,
      count: g.count,
      cards: g.cards
    });
    wss.clients.forEach((client) => {
      if (client.readyState === 1) client.send(payload);
    });
  });
}

function nextRank(rank) {
  const idx = RANKS.indexOf(rank);
  return RANKS[(idx + 1) % RANKS.length];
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

function clearTimers() {
  if (doubtTimer) { clearTimeout(doubtTimer); doubtTimer = null; }
  if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  state.doubtDeadline = null;
}

function broadcastState() {
  ensureHost();
  fixTurnIndex();

  const hostPlayer = state.players.find((p) => p.name === state.hostName);
  const turnPlayer = state.players[state.turnIndex] || null;

  const publicPlayers = state.players.map((p) => ({
    id: p.id,
    name: p.name,
    cardCount: Array.isArray(p.hand) ? p.hand.length : 0,
    cardsCount: Array.isArray(p.hand) ? p.hand.length : 0,
    connected: p.connected,
    isBot: !!p.isBot,
    isHost: p.name === state.hostName
  }));

  wss.clients.forEach((client) => {
    if (client.readyState !== 1) return;
    const me = state.players.find((p) => p.ws === client) || null;
    client.send(JSON.stringify({
      type: 'state',
      phase: state.phase,
      hostId: hostPlayer ? hostPlayer.id : null,
      hostName: state.hostName,
      turnPlayerId: turnPlayer ? turnPlayer.id : null,
      turnPlayerName: turnPlayer ? turnPlayer.name : null,
      turnIsBot: turnPlayer ? !!turnPlayer.isBot : false,
      turnIndex: state.turnIndex,
      currentRank: state.currentRank,
      pileCount: state.pile.length,
      lastPlay: state.lastPlay,
      playAnim: state.playAnim,
      doubtBanner: state.doubtBanner,
      doubtResult: state.doubtResult,
      doubtDeadline: state.doubtDeadline,
      doubtWindowMs: DOUBT_WINDOW_MS,
      winner: state.winner,
      log: state.log,
      settings: state.settings,
      players: publicPlayers,
      youId: me ? me.id : null,
      yourHand: me ? (me.hand || []) : []
    }));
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

function resetToLobby() {
  clearTimers();
  state.phase = 'lobby';
  state.turnIndex = 0;
  state.pile = [];
  state.currentRank = 'A';
  state.lastPlay = null;
  state.playAnim = null;
  state.doubtBanner = null;
  state.doubtResult = null;
  state.winner = null;
  state.log = '';
  state.players.forEach((p) => { p.hand = []; });
  state.players = state.players.filter((p) => p.connected || p.isBot);
  ensureHost();
  broadcastState();
  broadcastAdminState();
}

function checkWinner() {
  const empty = state.players.find((p) => p.hand.length === 0);
  if (empty) {
    clearTimers();
    state.phase = 'ended';
    state.winner = empty.name;
    state.log = `${empty.name} ha vinto!`;
    broadcastState();
    return true;
  }
  return false;
}

function advanceTurn() {
  if (checkWinner()) return;
  const prevIndex = state.turnIndex;
  state.turnIndex = (state.turnIndex + 1) % state.players.length;
  if (state.settings.rankMode === 'round' && state.turnIndex <= prevIndex) {
    state.currentRank = nextRank(state.currentRank);
  }
  state.phase = 'playing';
  broadcastState();
  scheduleBotIfNeeded();
}

function playCardsForPlayer(player, cardIds) {
  if (state.phase !== 'playing') return;
  const current = state.players[state.turnIndex];
  if (!current || current.id !== player.id) return;

  const chosen = [];
  const remaining = [];
  for (const c of player.hand) {
    if (cardIds.includes(c.id) && chosen.length < 4) chosen.push(c);
    else remaining.push(c);
  }
  if (!chosen.length) return;

  player.hand = remaining;
  state.pile.push(...chosen);
  state.lastPlay = {
    playerId: player.id,
    playerName: player.name,
    cards: chosen,
    declaredRank: state.currentRank
  };
  state.playAnim = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    playerId: player.id,
    playerName: player.name,
    count: chosen.length,
    declaredRank: state.currentRank
  };
  state.doubtBanner = null;
  state.log = `${player.name} ha giocato ${chosen.length} carte dichiarando ${state.currentRank}.`;

  const groups = discardPokersIfEnabled(player);
  notifyPokerDiscards(player, groups);

  if (checkWinner()) return;

  clearTimers();
  state.phase = 'doubt_window';
  state.doubtDeadline = Date.now() + DOUBT_WINDOW_MS;
  broadcastState();

  doubtTimer = setTimeout(() => {
    state.lastPlay = null;
    state.doubtDeadline = null;
    advanceTurn();
  }, DOUBT_WINDOW_MS);
}

function resolveDoubt(doubter) {
  if (state.phase !== 'doubt_window' || !state.lastPlay || !state.pile.length) return;
  if (state.lastPlay.playerId === doubter.id) return;
  clearTimers();

  const lastPlay = state.lastPlay;
  state.lastPlay = null;

  const actor = state.players.find((p) => p.id === lastPlay.playerId);
  const isTruth = lastPlay.cards.every((c) => c.rank === lastPlay.declaredRank);
  const loser = isTruth ? doubter : actor;
  const takenCount = state.pile.length;

  state.doubtBanner = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    doubterId: doubter.id,
    doubterName: doubter.name,
    actorName: actor ? actor.name : 'Giocatore'
  };

  let discardedText = '';
  if (loser) {
    loser.hand.push(...state.pile);
    const groups = discardPokersIfEnabled(loser);
    if (groups.length) {
      const total = groups.reduce((sum, g) => sum + g.count, 0);
      discardedText = ` (ma scarta Poker −${total}!)`;
      notifyPokerDiscards(loser, groups);
    }
  }
  state.pile = [];
  state.doubtResult = {
    isTruth,
    cards: lastPlay.cards,
    doubterName: doubter.name,
    loserName: loser ? loser.name : 'Nessuno',
    takenCount,
    discardedText
  };

  if (state.settings.rankMode === 'doubt') {
    state.currentRank = nextRank(state.currentRank);
  }

  state.phase = 'reveal';
  state.log = isTruth
    ? `${doubter.name} ha dubitato invano!`
    : `${doubter.name} ha scoperto il bluff di ${actor ? actor.name : 'giocatore'}!`;
  broadcastState();

  revealTimer = setTimeout(() => {
    state.doubtResult = null;
    state.doubtBanner = null;
    if (checkWinner()) return;
    const loserIdx = loser ? state.players.findIndex((p) => p.id === loser.id) : 0;
    state.turnIndex = (Math.max(0, loserIdx) + 1) % Math.max(1, state.players.length);
    state.phase = 'playing';
    broadcastState();
    scheduleBotIfNeeded();
  }, 3000);
}

function scheduleBotIfNeeded() {
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  if (state.phase !== 'playing' || !state.players.length) return;
  const current = state.players[state.turnIndex];
  if (!current || !current.isBot || !current.hand.length) return;

  botTimer = setTimeout(() => {
    if (state.phase !== 'playing') return;
    const matching = current.hand.filter((c) => c.rank === state.currentRank);
    const toPlay = matching.length ? matching.slice(0, Math.min(2, matching.length)) : [current.hand[0]];
    playCardsForPlayer(current, toPlay.map((c) => c.id));
  }, 1200);
}

function dealGame() {
  clearTimers();
  const n = state.players.length;
  const decksCount =
    state.settings.deckMode === '2' ? 2 :
    state.settings.deckMode === '1' ? 1 :
    (n >= 6 ? 2 : 1);

  const deck = buildDeck(decksCount);
  state.players.forEach((p) => { p.hand = []; });
  state.pile = [];
  state.currentRank = 'A';
  state.lastPlay = null;
  state.playAnim = null;
  state.doubtBanner = null;
  state.doubtResult = null;
  state.winner = null;
  state.turnIndex = 0;
  state.phase = 'playing';
  state.log = 'Partita iniziata! Tocca al primo giocatore.';

  let idx = 0;
  while (deck.length > 0) {
    state.players[idx % n].hand.push(deck.pop());
    idx++;
  }
  state.players.forEach((p) => {
    const groups = discardPokersIfEnabled(p);
    notifyPokerDiscards(p, groups);
  });
  broadcastState();
  scheduleBotIfNeeded();
}

wss.on('connection', (ws) => {
  ws.isAdminHost = false;
  let currentPlayer = null;
  console.log('[WS] Nuova connessione');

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
        if (currentPlayer) state.hostName = currentPlayer.name;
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
      console.log('[WS] join ricevuto:', name);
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
      broadcastState();
      broadcastAdminState();
      return;
    }

    if (!currentPlayer && !ws.isAdminHost) return;

    if (msg.type === 'setSettings' && isAuthorizedHost(ws, currentPlayer)) {
      state.settings = {
        deckMode: msg.deckMode || state.settings.deckMode,
        rankMode: msg.rankMode || state.settings.rankMode,
        discardPoker: typeof msg.discardPoker === 'boolean' ? msg.discardPoker : state.settings.discardPoker
      };
      broadcastState();
      return;
    }

    if ((msg.type === 'addBot' || msg.type === 'add_bot') && isAuthorizedHost(ws, currentPlayer)) {
      if (state.players.length >= 10) return;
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

    if (msg.type === 'removeBot' && isAuthorizedHost(ws, currentPlayer)) {
      const idx = [...state.players].map((p, i) => ({ p, i })).reverse().find((x) => x.p.isBot);
      if (idx) {
        state.players.splice(idx.i, 1);
        broadcastState();
      }
      return;
    }

    if (msg.type === 'start' && isAuthorizedHost(ws, currentPlayer)) {
      if (state.players.length >= 3) dealGame();
      return;
    }

    if (msg.type === 'restart' && isAuthorizedHost(ws, currentPlayer)) {
      if (state.players.length >= 3) dealGame();
      else resetToLobby();
      return;
    }

    if (msg.type === 'play' && currentPlayer && Array.isArray(msg.cardIds)) {
      playCardsForPlayer(currentPlayer, msg.cardIds);
      return;
    }

    if (msg.type === 'doubt' && currentPlayer) {
      resolveDoubt(currentPlayer);
      return;
    }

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
      scheduleBotIfNeeded();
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

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server Dubito in ascolto sulla porta ${PORT}`);
});
