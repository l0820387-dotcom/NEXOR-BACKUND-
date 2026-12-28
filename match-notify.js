'use strict';
// Push notifications for players (works even when the app is closed):
//   1. Host / admin sets or changes Room ID / Password  -> every joined player gets it.
//   2. Result uploaded                                  -> winners get "You won" with their name, the others get the winners' names.
// It listens to the database, so it reacts within seconds. A small marker saved on the match (roomNotifiedKey / resultNotified)
// makes sure nobody gets the same notification twice, even after a server restart.
const lib = require('./lib');
const core = require('./match-notify-core');
const db = lib.db;

const ROOM_QUIET_MS = 15 * 1000;   // wait until the host stopped typing (Room ID and password are often saved one after the other)
const RESULT_WAIT_MS = 3 * 1000;
const timers = new Map();

async function tokensFor(uids) {
  const out = [];
  for (const uid of new Set(uids)) {
    try {
      const u = (await db.ref(`users/${uid}`).get()).val() || {};
      if (u.pushEnabled === false) continue;           // player switched push off in Settings
      if (typeof u.fcmToken === 'string' && u.fcmToken) out.push(u.fcmToken);
    } catch (_) { /* skip this player */ }
  }
  return out;
}

async function send(uids, msg, extra) {
  const tokens = await tokensFor(uids);
  for (let i = 0; i < tokens.length; i += 500) {
    await lib.admin.messaging().sendEachForMulticast({
      tokens: tokens.slice(i, i + 500),
      notification: { title: msg.title, body: msg.body },
      data: Object.assign({ title: msg.title, body: msg.body }, extra || {}),
      android: { priority: 'high', notification: { channelId: 'blackoutx_default' } },
    });
  }
  return tokens.length;
}

/** claim a marker once: returns true for exactly one caller */
async function claim(ref, value) {
  const r = await ref.transaction((cur) => (cur === value ? undefined : value));
  return r.committed;
}

async function checkMatch(mid) {
  const ref = db.ref(`matches/${mid}`);
  const m = (await ref.get()).val();
  if (!m) return;
  if (core.needsRoomPush(m)) {
    const key = core.roomKey(m);
    if (await claim(ref.child('roomNotifiedKey'), key)) {
      const n = await send(core.joinedUids(m), core.roomMessage(m), { type: 'room', matchId: mid });
      console.log(`Room push for ${core.matchLabel(m)}: ${n} devices`);
    }
  }
  if (core.needsResultPush(m)) {
    if (await claim(ref.child('resultNotified'), true)) {
      const winners = core.winnersOf(m);
      const winUids = new Set(winners.map((w) => w.uid).filter(Boolean));
      for (const w of winners) if (w.uid) await send([w.uid], core.resultMessageForWinner(m, w), { type: 'result', matchId: mid });
      const others = core.joinedUids(m).filter((u) => !winUids.has(u));
      await send(others, core.resultMessageForAll(m, winners), { type: 'result', matchId: mid });
      console.log(`Result push for ${core.matchLabel(m)}: ${winners.length} winners`);
    }
  }
}

async function checkPvp(mid) {
  const ref = db.ref(`pvpMatches/${mid}`);
  const m = (await ref.get()).val();
  if (!m || !core.needsResultPush(m)) return;
  if (!(await claim(ref.child('resultNotified'), true))) return;
  for (const msg of core.pvpMessages(m)) await send([msg.uid], msg, { type: 'result', matchId: mid });
}

function later(key, ms, fn) {
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => { timers.delete(key); fn().catch((e) => console.error('Match notify failed:', e.message)); }, ms));
}

/** One time only: mark everything that already exists as "told", so old matches never send a notification. */
async function baseline() {
  const marker = db.ref('serverState/matchNotifyBaseline');
  if ((await marker.get()).exists()) return;
  const ups = {};
  const [ms, ps] = await Promise.all([db.ref('matches').get(), db.ref('pvpMatches').get()]);
  ms.forEach((c) => {
    const m = c.val() || {};
    if (String(m.roomId || '').trim()) ups[`matches/${c.key}/roomNotifiedKey`] = core.roomKey(m);
    if (m.resultDeclared === true) ups[`matches/${c.key}/resultNotified`] = true;
  });
  ps.forEach((c) => { if ((c.val() || {}).resultDeclared === true) ups[`pvpMatches/${c.key}/resultNotified`] = true; });
  await db.ref().update(ups);
  await marker.set(Date.now());
  console.log(`Match notifications baseline saved (${Object.keys(ups).length} markers)`);
}

async function start() {
  try { await baseline(); } catch (e) { console.error('Match notify baseline failed (will not start):', e.message); return; }
  const onMatch = (snap) => {
    const m = snap.val() || {};
    if (core.needsRoomPush(m)) later(`room:${snap.key}`, ROOM_QUIET_MS, () => checkMatch(snap.key));
    if (core.needsResultPush(m)) later(`result:${snap.key}`, RESULT_WAIT_MS, () => checkMatch(snap.key));
  };
  db.ref('matches').on('child_added', onMatch);
  db.ref('matches').on('child_changed', onMatch);
  const onPvp = (snap) => { if (core.needsResultPush(snap.val() || {})) later(`pvp:${snap.key}`, RESULT_WAIT_MS, () => checkPvp(snap.key)); };
  db.ref('pvpMatches').on('child_added', onPvp);
  db.ref('pvpMatches').on('child_changed', onPvp);
  console.log('Match notification job started (room id / password + results)');
}

module.exports = { start, checkMatch, checkPvp };
