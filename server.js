const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const RAW_ENV_PIN = String(process.env.HOST_PIN || '').trim();
const HOST_PIN = RAW_ENV_PIN || '1234';
const IS_HOST_PIN_FROM_ENV = Boolean(RAW_ENV_PIN);

const DOUBT_WINDOW_MS = 6000;
const REVEAL_DURATION_MS = 3000;
const BOT_DELAY_MS = 1200;
const OFFLINE_AFTER_MS = 15000;
const REMOVE_INACTIVE_AFTER_MS = 120000;
const MAX_BODY_BYTES = 64 * 1024;
const POKER_EVENT_TTL_MS = 12000;
const KICKED_TOKEN_TTL_MS = 60 * 60 * 1000;

const BOOT_ID = crypto.randomBytes(6).toString('hex');
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = ['♠', '♥', '♦', '♣'];

const ROOT_HTML = path.join(__dirname, 'index.html');
const PUBLIC_HTML = path.join(__dirname, 'public', 'index.html');
const HAS_ROOT_HTML = fs.existsSync(ROOT_HTML) && fs.statSync(ROOT_HTML).isFile();
const HAS_PUBLIC_HTML = fs.existsSync(PUBLIC_HTML) && fs.statSync(PUBLIC_HTML).isFile();
const HTML_PATH = HAS_ROOT_HTML ? ROOT_HTML : (HAS_PUBLIC_HTML ? PUBLIC_HTML : null);

const state = {
  version: 1,
  phase: 'lobby', // 'lobby' | 'playing' | 'doubt_window' | 'reveal' | 'ended'
  hostPlayerId: null,
  adminHostToken: null,
  players: [], // { id, name, token, hand, connected, lastSeen, isBot }
  turnIndex: 0,
  pile: [],
  currentRank: 'A',
  lastPlay: null, // { playerId, playerName, cards, declaredRank } (cards MAI inviate ai client)
  playAnim: null,
  doubtBanner: null,
  doubtResult: null,
  doubtDeadline: null,
  revealLoserId: null,
  pokerEvents: [],
  winner: null,
  log: '',
  settings: { deckMode: 'auto', rankMode: 'doubt', discardPoker: true }
};

const bannedNames = new Set();
const kickedTokens = new Map(); // token -> timestamp

let doubtTimer = null;
let revealTimer = null;
let botTimer = null;

function bumpVersion() {
  state.version += 1;
}

function normalizeName(name) {
  return String(name || '').trim().replace(/\s+/g, ' ').slice(0, 18);
}

function verifyHostPin(pin) {
  const a = Buffer.from(String(pin || '').trim(), 'utf8');
  const b = Buffer.from(HOST_PIN, 'utf8');
  if (a.length !== b.length || b.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildDeck(decksCount) {
  const count = decksCount === 2 ? 2 : 1;
  const deck = [];
  for (let d = 0; d < count; d++) {
    for (let r = 0; r < RANKS.length; r++) {
      for (let s = 0; s < SUITS.length; s++) {
        deck.push({
          id: `${d}-${RANKS[r]}-${SUITS[s]}-${crypto.randomBytes(3).toString('hex')}`,
          rank: RANKS[r],
          suit: SUITS[s]
        });
      }
    }
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = deck[i];
    deck[i] = deck[j];
    deck[j] = tmp;
  }
  return deck;
}

function pruneTransientEvents() {
  const now = Date.now();
  state.pokerEvents = state.pokerEvents.filter((ev) => now - ev.ts < POKER_EVENT_TTL_MS);
  for (const [tok, ts] of kickedTokens.entries()) {
    if (now - ts > KICKED_TOKEN_TTL_MS) kickedTokens.delete(tok);
  }
}

function discardPokersIfEnabled(player) {
  if (!state.settings.discardPoker || !Array.isArray(player.hand) || !player.hand.length) return [];
  const byRank = Object.create(null);
  for (let i = 0; i < player.hand.length; i++) {
    const c = player.hand[i];
    if (!byRank[c.rank]) byRank[c.rank] = [];
    byRank[c.rank].push(c);
  }

  const discardedGroups = [];
  const keep = [];
  const ranks = Object.keys(byRank);
  for (let i = 0; i < ranks.length; i++) {
    const rank = ranks[i];
    const cards = byRank[rank];
    const groupsCount = Math.floor(cards.length / 4);
    for (let g = 0; g < groupsCount; g++) {
      const four = cards.slice(g * 4, g * 4 + 4);
      discardedGroups.push({
        id: `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        playerId: player.id,
        playerName: player.name,
        rank,
        count: 4,
        cards: four,
        ts: Date.now()
      });
    }
    const leftover = cards.slice(groupsCount * 4);
    for (let k = 0; k < leftover.length; k++) keep.push(leftover[k]);
  }
  player.hand = keep;
  return discardedGroups;
}

function recordPokerEvents(groups) {
  if (!groups || !groups.length) return;
  for (let i = 0; i < groups.length; i++) {
    state.pokerEvents.push(groups[i]);
  }
  if (state.pokerEvents.length > 20) {
    state.pokerEvents = state.pokerEvents.slice(-20);
  }
}

function nextRank(rank) {
  const idx = RANKS.indexOf(rank);
  if (idx === -1) return RANKS[0];
  return RANKS[(idx + 1) % RANKS.length];
}

function clearTimers() {
  if (doubtTimer) { clearTimeout(doubtTimer); doubtTimer = null; }
  if (revealTimer) { clearTimeout(revealTimer); revealTimer = null; }
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  state.doubtDeadline = null;
}

function ensureHost() {
  if (!state.players.length) {
    state.hostPlayerId = null;
    return;
  }
  if (state.adminHostToken) {
    if (state.hostPlayerId && !state.players.some((p) => p.id === state.hostPlayerId && !p.isBot)) {
      state.hostPlayerId = null;
    }
    return;
  }
  const existing = state.players.find((p) => p.id === state.hostPlayerId && !p.isBot);
  if (!existing) {
    const firstConnected = state.players.find((p) => !p.isBot && p.connected);
    const firstHuman = firstConnected || state.players.find((p) => !p.isBot);
    state.hostPlayerId = firstHuman ? firstHuman.id : null;
  }
}

function findPlayerByToken(token) {
  if (!token) return null;
  return state.players.find((p) => !p.isBot && p.token === token) || null;
}

function isAdminHostRequest(hostToken) {
  return Boolean(hostToken && state.adminHostToken && hostToken === state.adminHostToken);
}

function isAuthorizedHost(callerPlayer, hostToken) {
  if (state.adminHostToken) {
    return isAdminHostRequest(hostToken);
  }
  return Boolean(callerPlayer && state.hostPlayerId && callerPlayer.id === state.hostPlayerId);
}

function buildStateFor(callerPlayer, hostToken) {
  ensureHost();
  pruneTransientEvents();

  if (state.players.length > 0) {
    if (state.turnIndex < 0 || state.turnIndex >= state.players.length) {
      state.turnIndex = 0;
    }
  } else {
    state.turnIndex = 0;
  }

  const isAdmin = isAdminHostRequest(hostToken);
  const isHost = isAuthorizedHost(callerPlayer, hostToken);
  const turnPlayer = state.players[state.turnIndex] || null;

  const publicPlayers = state.players.map((p) => ({
    id: p.id,
    name: p.name,
    cardCount: Array.isArray(p.hand) ? p.hand.length : 0,
    connected: p.isBot ? true : Boolean(p.connected),
    isBot: Boolean(p.isBot),
    isHost: Boolean(state.hostPlayerId && p.id === state.hostPlayerId)
  }));

  const safeLastPlay = state.lastPlay
    ? {
        playerId: state.lastPlay.playerId,
        playerName: state.lastPlay.playerName,
        count: state.lastPlay.cards.length,
        declaredRank: state.lastPlay.declaredRank
      }
    : null;

  return {
    bootId: BOOT_ID,
    version: state.version,
    serverTime: Date.now(),
    phase: state.phase,
    hostId: state.hostPlayerId,
    isHost,
    isAdminHost: isAdmin,
    hostClaimedByPin: Boolean(state.adminHostToken),
    turnPlayerId: turnPlayer ? turnPlayer.id : null,
    turnPlayerName: turnPlayer ? turnPlayer.name : null,
    turnIsBot: turnPlayer ? Boolean(turnPlayer.isBot) : false,
    turnIndex: state.turnIndex,
    currentRank: state.currentRank,
    pileCount: state.pile.length,
    lastPlay: safeLastPlay,
    playAnim: state.playAnim,
    doubtBanner: state.doubtBanner,
    doubtResult: state.doubtResult,
    doubtDeadline: state.doubtDeadline,
    doubtWindowMs: DOUBT_WINDOW_MS,
    pokerEvents: state.pokerEvents,
    winner: state.winner,
    log: state.log,
    settings: state.settings,
    players: publicPlayers,
    bannedNames: isAdmin ? Array.from(bannedNames) : [],
    youId: callerPlayer ? callerPlayer.id : null,
    youName: callerPlayer ? callerPlayer.name : null,
    yourHand: callerPlayer ? callerPlayer.hand : []
  };
}

function resetToLobby(message) {
  clearTimers();
  state.phase = 'lobby';
  state.turnIndex = 0;
  state.pile = [];
  state.currentRank = 'A';
  state.lastPlay = null;
  state.playAnim = null;
  state.doubtBanner = null;
  state.doubtResult = null;
  state.revealLoserId = null;
  state.pokerEvents = [];
  state.winner = null;
  state.log = message || '';
  for (let i = 0; i < state.players.length; i++) {
    state.players[i].hand = [];
  }
  state.players = state.players.filter((p) => p.connected || p.isBot);
  ensureHost();
  bumpVersion();
}

function checkWinner() {
  const empty = state.players.find((p) => Array.isArray(p.hand) && p.hand.length === 0);
  if (empty) {
    clearTimers();
    state.phase = 'ended';
    state.winner = empty.name;
    state.lastPlay = null;
    state.doubtDeadline = null;
    state.revealLoserId = null;
    state.log = `${empty.name} ha vinto!`;
    bumpVersion();
    return true;
  }
  return false;
}

function advanceTurn() {
  if (!state.players.length) {
    resetToLobby();
    return;
  }
  if (checkWinner()) return;

  let prev = state.turnIndex % state.players.length;
  let next = (prev + 1) % state.players.length;
  let wrapped = next <= prev;
  let checked = 0;
  while (
    checked < state.players.length &&
    !state.players[next].isBot &&
    !state.players[next].connected
  ) {
    prev = next;
    next = (next + 1) % state.players.length;
    if (next <= prev) wrapped = true;
    checked++;
  }

  state.turnIndex = next;
  if (state.settings.rankMode === 'round' && wrapped) {
    state.currentRank = nextRank(state.currentRank);
  }
  state.phase = 'playing';
  bumpVersion();
  scheduleBotIfNeeded();
}

function playCardsForPlayer(player, cardIds) {
  if (state.phase !== 'playing') {
    return { ok: false, message: 'Non è il momento di giocare carte.' };
  }
  if (!state.players.length) {
    return { ok: false, message: 'Tavolo vuoto.' };
  }
  const current = state.players[state.turnIndex];
  if (!current || current.id !== player.id) {
    return { ok: false, message: 'Non è il tuo turno.' };
  }
  if (!Array.isArray(cardIds) || !cardIds.length) {
    return { ok: false, message: 'Seleziona da 1 a 4 carte.' };
  }

  const uniqueIds = Array.from(new Set(cardIds.map(String)));
  if (uniqueIds.length < 1 || uniqueIds.length > 4) {
    return { ok: false, message: 'Puoi giocare da 1 a 4 carte.' };
  }

  const chosen = [];
  const remaining = [];
  for (let i = 0; i < player.hand.length; i++) {
    const c = player.hand[i];
    if (uniqueIds.indexOf(c.id) !== -1) chosen.push(c);
    else remaining.push(c);
  }

  if (chosen.length !== uniqueIds.length) {
    return { ok: false, message: 'Alcune carte selezionate non sono più in mano. Riprova.' };
  }

  player.hand = remaining;
  for (let i = 0; i < chosen.length; i++) state.pile.push(chosen[i]);

  state.lastPlay = {
    playerId: player.id,
    playerName: player.name,
    cards: chosen,
    declaredRank: state.currentRank
  };
  state.playAnim = {
    id: `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    playerId: player.id,
    playerName: player.name,
    count: chosen.length,
    declaredRank: state.currentRank
  };
  state.doubtBanner = null;
  state.doubtResult = null;

  let extra = '';
  const groups = discardPokersIfEnabled(player);
  if (groups.length) {
    const total = groups.reduce((sum, g) => sum + g.count, 0);
    extra = ` (e scarta Poker −${total}!)`;
    recordPokerEvents(groups);
  }

  state.log = `${player.name} ha giocato ${chosen.length} ${chosen.length === 1 ? 'carta' : 'carte'} dichiarando ${state.currentRank}${extra}.`;

  // NON controllare il vincitore qui: prima si apre sempre la finestra DUBITO! da 6s
  clearTimers();
  state.phase = 'doubt_window';
  state.doubtDeadline = Date.now() + DOUBT_WINDOW_MS;
  bumpVersion();

  doubtTimer = setTimeout(() => {
    doubtTimer = null;
    if (state.phase !== 'doubt_window') return;
    state.lastPlay = null;
    state.doubtDeadline = null;
    if (checkWinner()) return;
    advanceTurn();
  }, DOUBT_WINDOW_MS);

  return { ok: true };
}

function resolveDoubt(doubter) {
  if (state.phase !== 'doubt_window' || !state.lastPlay || !state.pile.length) {
    return { ok: false, message: 'Finestra DUBITO! non attiva.' };
  }
  if (state.lastPlay.playerId === doubter.id) {
    return { ok: false, message: 'Non puoi dubitare della tua stessa giocata.' };
  }

  clearTimers();
  const lastPlay = state.lastPlay;
  state.lastPlay = null;

  const actor = state.players.find((p) => p.id === lastPlay.playerId) || null;
  const isTruth = lastPlay.cards.every((c) => c.rank === lastPlay.declaredRank);
  const loser = isTruth ? doubter : actor;
  const takenCount = state.pile.length;

  state.doubtBanner = {
    id: `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    doubterId: doubter.id,
    doubterName: doubter.name,
    actorName: lastPlay.playerName
  };

  let discardedText = '';
  if (loser) {
    for (let i = 0; i < state.pile.length; i++) loser.hand.push(state.pile[i]);
    const groups = discardPokersIfEnabled(loser);
    if (groups.length) {
      const total = groups.reduce((sum, g) => sum + g.count, 0);
      discardedText = ` (ma scarta Poker −${total}!)`;
      recordPokerEvents(groups);
    }
  }

  state.pile = [];
  state.doubtResult = {
    isTruth,
    cards: lastPlay.cards,
    declaredRank: lastPlay.declaredRank,
    doubterName: doubter.name,
    actorName: lastPlay.playerName,
    loserName: loser ? loser.name : 'Nessuno',
    takenCount,
    discardedText
  };

  if (state.settings.rankMode === 'doubt') {
    state.currentRank = nextRank(state.currentRank);
  }

  state.phase = 'reveal';
  state.revealLoserId = loser ? loser.id : null;
  state.log = isTruth
    ? `${doubter.name} ha dubitato invano!`
    : `${doubter.name} ha scoperto il bluff di ${lastPlay.playerName}!`;
  bumpVersion();

  revealTimer = setTimeout(() => {
    revealTimer = null;
    if (state.phase !== 'reveal') return;
    state.doubtResult = null;
    state.doubtBanner = null;
    const loserId = state.revealLoserId;
    state.revealLoserId = null;

    if (checkWinner()) return;
    if (!state.players.length) {
      resetToLobby();
      return;
    }

    if (loserId) {
      const loserIdx = state.players.findIndex((p) => p.id === loserId);
      if (loserIdx !== -1) {
        state.turnIndex = (loserIdx + 1) % state.players.length;
      } else {
        state.turnIndex = state.turnIndex % state.players.length;
      }
    } else {
      state.turnIndex = state.turnIndex % state.players.length;
    }

    state.phase = 'playing';
    bumpVersion();
    scheduleBotIfNeeded();
  }, REVEAL_DURATION_MS);

  return { ok: true };
}

function scheduleBotIfNeeded() {
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  if (state.phase !== 'playing' || !state.players.length) return;
  const current = state.players[state.turnIndex];
  if (!current || !current.isBot) return;
  if (!current.hand.length) {
    if (!checkWinner()) advanceTurn();
    return;
  }

  botTimer = setTimeout(() => {
    botTimer = null;
    if (state.phase !== 'playing' || !state.players.length) return;
    const active = state.players[state.turnIndex];
    if (!active || active.id !== current.id || !active.isBot) return;
    if (!active.hand.length) {
      if (!checkWinner()) advanceTurn();
      return;
    }
    const matching = active.hand.filter((c) => c.rank === state.currentRank);
    const toPlay = matching.length
      ? matching.slice(0, Math.min(2, matching.length))
      : [active.hand[0]];
    playCardsForPlayer(active, toPlay.map((c) => c.id));
  }, BOT_DELAY_MS);
}

function dealGame() {
  clearTimers();
  const n = state.players.length;
  const decksCount =
    state.settings.deckMode === '2' ? 2 :
    state.settings.deckMode === '1' ? 1 :
    (n >= 6 ? 2 : 1);

  const deck = buildDeck(decksCount);
  for (let i = 0; i < state.players.length; i++) state.players[i].hand = [];
  state.pile = [];
  state.currentRank = 'A';
  state.lastPlay = null;
  state.playAnim = null;
  state.doubtBanner = null;
  state.doubtResult = null;
  state.revealLoserId = null;
  state.pokerEvents = [];
  state.winner = null;

  let idx = 0;
  while (deck.length > 0) {
    state.players[idx % n].hand.push(deck.pop());
    idx++;
  }

  for (let i = 0; i < state.players.length; i++) {
    const groups = discardPokersIfEnabled(state.players[i]);
    recordPokerEvents(groups);
  }

  const firstActive = state.players.findIndex((p) => p.isBot || p.connected);
  state.turnIndex = firstActive !== -1 ? firstActive : 0;
  state.phase = 'playing';
  state.log = `Partita iniziata! Tocca a ${state.players[state.turnIndex].name}.`;
  bumpVersion();

  if (checkWinner()) return;
  scheduleBotIfNeeded();
}

function removePlayer(target, options) {
  const opts = options || {};
  const idx = state.players.findIndex((p) => p.id === target.id);
  if (idx === -1) return;

  if (!target.isBot) {
    if (opts.banIfHuman) {
      const cleanName = normalizeName(target.name).toLowerCase();
      if (cleanName) bannedNames.add(cleanName);
    }
    if (opts.reason === 'kick' && target.token) {
      kickedTokens.set(target.token, Date.now());
    }
  }

  if (state.hostPlayerId === target.id) {
    state.hostPlayerId = null;
  }

  state.players.splice(idx, 1);

  if (state.phase === 'lobby' || state.phase === 'ended') {
    state.turnIndex = 0;
    ensureHost();
    bumpVersion();
    return;
  }

  if (state.players.length < 2) {
    resetToLobby("Giocatori insufficienti: ritorno in sala d'attesa.");
    return;
  }

  if (idx < state.turnIndex) {
    state.turnIndex = Math.max(0, state.turnIndex - 1);
  }
  if (state.turnIndex >= state.players.length) {
    state.turnIndex = 0;
  }

  if (state.phase === 'doubt_window' && state.lastPlay && state.lastPlay.playerId === target.id) {
    clearTimers();
    state.lastPlay = null;
    state.doubtDeadline = null;
    state.phase = 'playing';
    state.log = `${target.name} è uscito durante DUBITO!: si prosegue con ${state.players[state.turnIndex].name}.`;
    ensureHost();
    bumpVersion();
    scheduleBotIfNeeded();
    return;
  }

  if (state.phase === 'playing') {
    if (checkWinner()) return;
    state.log = `${target.name} ha lasciato il tavolo.`;
    ensureHost();
    bumpVersion();
    scheduleBotIfNeeded();
    return;
  }

  ensureHost();
  bumpVersion();
}

function cleanupInactivePlayers() {
  const now = Date.now();
  let changed = false;
  const toRemove = [];

  for (let i = 0; i < state.players.length; i++) {
    const p = state.players[i];
    if (p.isBot) continue;
    const idleMs = now - p.lastSeen;
    if (idleMs > REMOVE_INACTIVE_AFTER_MS) {
      toRemove.push(p);
    } else if (idleMs > OFFLINE_AFTER_MS && p.connected) {
      p.connected = false;
      changed = true;
    }
  }

  for (let i = 0; i < toRemove.length; i++) {
    removePlayer(toRemove[i], { banIfHuman: false, reason: 'timeout' });
  }

  if (changed && toRemove.length === 0) {
    ensureHost();
    bumpVersion();
  }
  pruneTransientEvents();
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0'
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () 
