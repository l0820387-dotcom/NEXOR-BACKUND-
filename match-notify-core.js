'use strict';
// Pure helpers (no Firebase) for the match notifications: room id / password updated, result uploaded (winners).

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function str(v) { return v === undefined || v === null ? '' : String(v).trim(); }
function money(v) { const n = Math.round(num(v) * 100) / 100; return Number.isInteger(n) ? String(n) : n.toFixed(2); }

/** "Title #No" used in every message. */
function matchLabel(m) { return `${str(m.title) || 'Match'}${str(m.matchNo) ? ' #' + str(m.matchNo) : ''}`; }

/** Same string = same room details, so a changed Room ID or password makes a new key. */
function roomKey(m) { return `${str(m.roomId)}|${str(m.roomPass)}`; }

/** Room ID / password was set or changed and the players were not told about this exact version yet. */
function needsRoomPush(m) {
  if (!m || !str(m.roomId)) return false;
  if (m.status !== 'upcoming' && m.status !== 'ongoing') return false;
  if (m.refunded === true || m.resultDeclared === true) return false;
  return roomKey(m) !== str(m.roomNotifiedKey);
}

/** Result was uploaded and the players were not told yet. */
function needsResultPush(m) {
  if (!m || m.resultDeclared !== true || m.resultNotified === true) return false;
  return true;
}

/** Every different player who joined (a team can hold several slots). */
function joinedUids(m) {
  const out = new Set();
  for (const s of Object.values((m && m.slots) || {})) { const u = s && s.uid ? String(s.uid) : ''; if (u) out.add(u); }
  return [...out];
}

/** Winners = players who got a prize, best first. Several slots of one player are added together. */
function winnersOf(m) {
  const slots = (m && m.slots) || {};
  const per = new Map();
  for (const [k, r] of Object.entries((m && m.results) || {})) {
    const prize = num(r && r.prize);
    if (prize <= 0) continue;
    const slot = slots[k] || {};
    const uid = slot.uid ? String(slot.uid) : '';
    const name = str(r.username) || str(slot.username) || str(r.ign) || 'Player';
    const key = uid || `name:${name}`;
    const cur = per.get(key) || { uid, name, prize: 0 };
    cur.prize += prize;
    per.set(key, cur);
  }
  return [...per.values()].sort((a, b) => b.prize - a.prize);
}

function roomMessage(m) {
  const pass = str(m.roomPass);
  return { title: 'Room ID & Password Updated', body: `${matchLabel(m)}: Room ID ${str(m.roomId)}${pass ? ' | Password ' + pass : ''}` };
}

/** Message for everybody who played but did not win. */
function resultMessageForAll(m, winners) {
  if (!winners.length) return { title: `Result uploaded: ${matchLabel(m)}`, body: 'The match is completed. Open My Matches to see the result.' };
  const top = winners.slice(0, 5).map((w) => `${w.name} (₹${money(w.prize)})`).join(', ');
  const more = winners.length > 5 ? ` +${winners.length - 5} more` : '';
  return { title: `Match completed: ${matchLabel(m)}`, body: `Winners: ${top}${more}` };
}

/** Message for one winner. */
function resultMessageForWinner(m, w) {
  return { title: 'You won!', body: `Congratulations ${w.name}! You won ₹${money(w.prize)} in ${matchLabel(m)}` };
}

/** Player Match (1 v 1) result: winner gets one message, the other player another. */
function pvpMessages(m) {
  const players = Object.values((m && m.players) || {}).filter((p) => p && p.uid);
  const label = str(m.title) || 'Player Match';
  const wName = str(m.winnerName) || 'Winner';
  const out = [];
  for (const p of players) {
    const uid = String(p.uid);
    if (uid === str(m.winnerUid)) out.push({ uid, title: 'You won!', body: `Congratulations ${wName}! You won ₹${money(m.prize)} in ${label}` });
    else out.push({ uid, title: `Match completed: ${label}`, body: `${wName} won this match.` });
  }
  return out;
}

module.exports = { matchLabel, roomKey, needsRoomPush, needsResultPush, joinedUids, winnersOf, roomMessage, resultMessageForAll, resultMessageForWinner, pvpMessages, money };
