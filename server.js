const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

const SERVER_URL = `http://${getLocalIP()}:${PORT}`;

const server = http.createServer(async (req, res) => {
  if (req.url === '/info') {
    try {
      const qr = await QRCode.toDataURL(SERVER_URL, { width: 220, margin: 1 });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ url: SERVER_URL, qr }));
    } catch {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ url: SERVER_URL, qr: null }));
    }
    return;
  }

  const filePath = path.join(__dirname, 'public', req.url === '/' ? 'index.html' : req.url);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('File non trovato');
      return;
    }
    const ext = path.extname(filePath);
    const contentType = ext === '.html' ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

let state = {
  phase: 'lobby',
  hostId: null,
  players: [],
  settings: { deckMode: 'auto', rankMode: 'doubt', discardPoker: true },
  pile: [],
  currentRankIndex: 0,
  turnIndex: 0,
  lastPlay: null,
  doubtResult: null,
  winner: null,
  log: 'In attesa dei giocatori...'
};

let botTimer = null;
let doubtTimer = null;
let nextPlayerId = 1;

function makeDeck(numDecks) {
  const deck = [];
  for (let d = 0; d < numDecks; d++) {
    for (const s of SUITS) {
      for (const r of RANKS) {
        deck.push({ id: `${d}-${r}${s}-${Math.random().toString(36).slice(2, 6)}`, rank: r, suit: s });
      }
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function getNumDecks(count) {
  if (state.settings.deckMode === '1') return 1;
  if (state.settings.deckMode === '2') return 2;
  return count >= 6 ? 2 : 1;
}

function discardPokersForPlayer(player) {
  if (!state.settings.discardPoker) return [];
  const counts = {};
  for (const c of player.hand) counts[c.rank] = (counts[c.rank] || 0) + 1;
  const discardedRanks = [];
  for (const rank of Object.keys(counts)) {
    while (counts[rank] >= 4) {
      let removed = 0;
      player.hand = player.hand.filter(c => {
        if (c.rank === rank && removed < 4) { removed++; return false; }
        return true;
      });
      counts[rank] -= 4;
      discardedRanks.push(rank);
    }
  }
  return discardedRanks;
}

function broadcast() {
  const publicPlayers = state.players.map(p => ({
    id: p.id, name: p.name, isBot: p.isBot, cardCount: p.hand.length
  }));
  for (const p of state.players) {
    if (!p.isBot && p.ws && p.ws.readyState === 1) {
      p.ws.send(JSON.stringify({
        type: 'state',
        youId: p.id,
        phase: state.phase,
        hostId: state.hostId,
        settings: state.settings,
        players: publicPlayers,
        yourHand: p.hand,
        pileCount: state.pile.length,
        currentRank: RANKS[state.currentRankIndex],
        turnIndex: state.turnIndex,
        turnPlayerId: state.players[state.turnIndex]?.id || null,
        lastPlay: state.lastPlay ? {
          playerId: state.lastPlay.playerId,
          playerName: state.lastPlay.playerName,
          count: state.lastPlay.count,
          declaredRank: state.lastPlay.declaredRank
        } : null,
        doubtResult: state.doubtResult,
        winner: state.winner,
        log: state.log
      }));
    }
  }
}

function clearTimers() {
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  if (doubtTimer) { clearTimeout(doubtTimer); doubtTimer = null; }
}

function checkImmediateWin() {
  const winner = state.players.find(p => p.hand.length === 0);
  if (winner) {
    clearTimers();
    state.winner = winner.name;
    state.phase = 'ended';
    state.log = `🎉 ${winner.name} ha vinto la partita!`;
    broadcast();
    return true;
  }
  return false;
}

function startGame() {
  if (state.players.length < 3) return;
  clearTimers();
  const deck = makeDeck(getNumDecks(state.players.length));
  state.players.forEach(p => { p.hand = []; });
  deck.forEach((card, idx) => state.players[idx % state.players.length].hand.push(card));
  const discardedNotes = [];
  for (const p of state.players) {
    const disc = discardPokersForPlayer(p);
    if (disc.length > 0) discardedNotes.push(`${p.name} scarta Poker di ${disc.join(', ')}`);
  }
  state.pile = [];
  state.currentRankIndex = 0;
  state.turnIndex = 0;
  state.lastPlay = null;
  state.doubtResult = null;
  state.winner = null;
  state.phase = 'playing';
  state.log = `Partita iniziata! ${discardedNotes.length ? discardedNotes.join(' • ') + '. ' : ''}Tocca a ${state.players[0].name}.`;
  broadcast();
  maybeScheduleBotTurn();
}

function playCards(playerId, cardIds) {
  if (state.phase !== 'playing') return;
  const player = state.players[state.turnIndex];
  if (!player || player.id !== playerId) return;
  if (!Array.isArray(cardIds) || cardIds.length < 1 || cardIds.length > 4) return;
  const selected = [];
  player.hand = player.hand.filter(c => {
    if (cardIds.includes(c.id)) { selected.push(c); return false; }
    return true;
  });
  if (!selected.length) return;
  const declaredRank = RANKS[state.currentRankIndex];
  state.pile.push(...selected);
  state.lastPlay = { playerId: player.id, playerName: player.name, cards: selected, declaredRank, count: selected.length };
  state.phase = 'doubt_window';
  state.log = `${player.name} ha giocato ${selected.length} ${selected.length === 1 ? 'carta' : 'carte'} come ${declaredRank}. Qualcuno DUBITA?`;
  broadcast();
  doubtTimer = setTimeout(() => {
    if (state.phase !== 'doubt_window') return;
    const botDoubter = state.players.find(p => p.isBot && p.id !== player.id && (player.hand.length === 0 ? Math.random() < 0.55 : Math.random() < 0.18));
    if (botDoubter) resolveDoubt(botDoubter.id);
    else advanceTurnAfterPlay();
  }, 4000);
}

function resolveDoubt(doubterId) {
  if (state.phase !== 'doubt_window' || !state.lastPlay) return;
  clearTimers();
  const doubter = state.players.find(p => p.id === doubterId);
  const actor = state.players.find(p => p.id === state.lastPlay.playerId);
  if (!doubter || !actor || doubter.id === actor.id) return;
  const isTruth = state.lastPlay.cards.every(c => c.rank === state.lastPlay.declaredRank);
  const loser = isTruth ? doubter : actor;
  loser.hand.push(...state.pile);
  const taken = state.pile.length;
  state.pile = [];
  const disc = discardPokersForPlayer(loser);
  const discText = disc.length ? ` (e scarta Poker di ${disc.join(', ')}!)` : '';
  state.doubtResult = {
    doubterName: doubter.name, actorName: actor.name, declaredRank: state.lastPlay.declaredRank,
    cards: state.lastPlay.cards, isTruth, loserName: loser.name, takenCount: taken, discardedText: discText
  };
  state.phase = 'reveal';
  state.log = isTruth
    ? `${doubter.name} ha sbagliato! ${actor.name} diceva la verità. ${doubter.name} prende ${taken} carte${discText}.`
    : `BECCATO! ${actor.name} ha bluffato e prende ${taken} carte${discText}!`;
  broadcast();
  setTimeout(() => {
    if (state.phase !== 'reveal') return;
    if (checkImmediateWin()) return;
    state.doubtResult = null;
    state.lastPlay = null;
    state.currentRankIndex = (state.currentRankIndex + 1) % RANKS.length;
    state.turnIndex = (state.players.indexOf(actor) + 1) % state.players.length;
    state.phase = 'playing';
    state.log = `Tocca a ${state.players[state.turnIndex].name} (${RANKS[state.currentRankIndex]}).`;
    broadcast();
    maybeScheduleBotTurn();
  }, 3200);
}

function advanceTurnAfterPlay() {
  if (checkImmediateWin()) return;
  state.turnIndex = (state.turnIndex + 1) % state.players.length;
  if (state.settings.rankMode === 'round' && state.turnIndex === 0) {
    state.currentRankIndex = (state.currentRankIndex + 1) % RANKS.length;
  }
  state.phase = 'playing';
  state.log = `Nessuno dubita. Tocca a ${state.players[state.turnIndex].name} (${RANKS[state.currentRankIndex]}).`;
  broadcast();
  maybeScheduleBotTurn();
}

function maybeScheduleBotTurn() {
  if (state.phase !== 'playing') return;
  const current = state.players[state.turnIndex];
  if (!current || !current.isBot) return;
  botTimer = setTimeout(() => {
    if (state.phase !== 'playing') return;
    const rank = RANKS[state.currentRankIndex];
    const matching = current.hand.filter(c => c.rank === rank);
    const chosen = (matching.length > 0 && Math.random() < 0.78)
      ? matching.slice(0, Math.min(matching.length, 4))
      : current.hand.slice(0, Math.min(current.hand.length, Math.random() < 0.7 ? 1 : 2));
    playCards(current.id, chosen.map(c => c.id));
  }, 1400);
}

wss.on('connection', ws => {
  let myId = null;
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'join') {
      if (state.players.length >= 10) {
        ws.send(JSON.stringify({ type: 'error', message: 'Tavolo pieno (max 10 giocatori).' }));
        return;
      }
      myId = 'p' + (nextPlayerId++);
      const name = String(msg.name || 'Giocatore').trim().slice(0, 18);
      state.players.push({ id: myId, name, isBot: false, hand: [], ws });
      if (!state.hostId) state.hostId = myId;
      state.log = `${name} è entrato al tavolo.`;
      broadcast();
    }
    if (msg.type === 'addBot' && myId === state.hostId && state.phase === 'lobby' && state.players.length < 10) {
      state.players.push({ id: 'b' + (nextPlayerId++), name: `Bot ${state.players.length}`, isBot: true, hand: [] });
      broadcast();
    }
    if (msg.type === 'removeBot' && myId === state.hostId && state.phase === 'lobby') {
      const idx = state.players.map(p => p.isBot).lastIndexOf(true);
      if (idx !== -1) state.players.splice(idx, 1);
      broadcast();
    }
    if (msg.type === 'setSettings' && myId === state.hostId && state.phase === 'lobby') {
      if (msg.deckMode) state.settings.deckMode = msg.deckMode;
      if (msg.rankMode) state.settings.rankMode = msg.rankMode;
      if (typeof msg.discardPoker === 'boolean') state.settings.discardPoker = msg.discardPoker;
      broadcast();
    }
    if (msg.type === 'start' && myId === state.hostId && state.phase === 'lobby') startGame();
    if (msg.type === 'play' && myId) playCards(myId, msg.cardIds);
    if (msg.type === 'doubt' && myId) resolveDoubt(myId);
    if (msg.type === 'restart' && myId === state.hostId) startGame();
  });
  ws.on('close', () => {
    if (!myId) return;
    state.players = state.players.filter(p => p.id !== myId);
    if (state.hostId === myId) {
      const nextHuman = state.players.find(p => !p.isBot);
      state.hostId = nextHuman ? nextHuman.id : null;
    }
    if (!state.players.length) {
      clearTimers();
      state.phase = 'lobby';
      state.log = 'In attesa dei giocatori...';
    }
    broadcast();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nDUBITO LAN - Contigiano The Games\nApri sui telefoni: ${SERVER_URL}\n`);
});
