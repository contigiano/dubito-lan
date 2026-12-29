const HOST_PIN = String(process.env.HOST_PIN || '1234').trim();

function isAuthorizedHost(ws, state) {
  return Boolean(ws && (ws.isAdminHost || (state && ws.id === state.hostId)));
}

// Dentro la gestione messaggi WebSocket (switch / if):
// 1) Quando arriva claim_host:
if (msg.type === 'claim_host') {
  const ok = String(msg.pin || '').trim() === HOST_PIN;
  if (ok && typeof wss !== 'undefined' && wss.clients) {
    wss.clients.forEach((client) => {
      client.isAdminHost = (client === ws);
      if (client.readyState === 1) {
        client.send(JSON.stringify({ type: 'host_status', isHost: client === ws }));
      }
    });
    if (state) state.hostId = ws.id;
  } else {
    ws.isAdminHost = false;
    ws.send(JSON.stringify({ type: 'host_status', isHost: false }));
  }
  if (typeof broadcastState === 'function') broadcastState();
}

// 2) Sui comandi start / addBot / add_bot / removeBot:
// Sostituisca il vecchio controllo (es. ws.id !== state.hostId) con:
// if (!isAuthorizedHost(ws, state)) return;
