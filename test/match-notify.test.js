'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../match-notify-core');

test('room push only when Room ID is set and the version is new', () => {
  assert.equal(c.needsRoomPush({ status: 'upcoming', roomId: '' }), false);
  assert.equal(c.needsRoomPush({ status: 'upcoming', roomId: '123', roomPass: 'a' }), true);
  assert.equal(c.needsRoomPush({ status: 'upcoming', roomId: '123', roomPass: 'a', roomNotifiedKey: '123|a' }), false);
  assert.equal(c.needsRoomPush({ status: 'upcoming', roomId: '123', roomPass: 'b', roomNotifiedKey: '123|a' }), true);
  assert.equal(c.needsRoomPush({ status: 'completed', roomId: '123' }), false);
  assert.equal(c.needsRoomPush({ status: 'cancelled', roomId: '123' }), false);
});

test('room message carries match, room id and password', () => {
  const r = c.roomMessage({ title: 'Solo', matchNo: '55', roomId: '9876', roomPass: 'xy' });
  assert.equal(r.body, 'Solo #55: Room ID 9876 | Password xy');
});

test('winners are the prize players, best first, slots of one player are added', () => {
  const m = { slots: { a: { uid: 'u1', username: 'Ravi' }, b: { uid: 'u1', username: 'Ravi' }, c: { uid: 'u2', username: 'Sam' }, d: { uid: 'u3', username: 'Zed' } },
    results: { a: { username: 'Ravi', prize: 5 }, b: { username: 'Ravi', prize: 3 }, c: { username: 'Sam', prize: 10 }, d: { username: 'Zed', prize: 0 } } };
  const w = c.winnersOf(m);
  assert.deepStrictEqual(w.map((x) => [x.name, x.prize]), [['Sam', 10], ['Ravi', 8]]);
  assert.deepStrictEqual(c.joinedUids(m).sort(), ['u1', 'u2', 'u3']);
  assert.match(c.resultMessageForAll({ title: 'Solo', matchNo: 1 }, w).body, /Winners: Sam \(₹10\), Ravi \(₹8\)/);
  assert.match(c.resultMessageForWinner({ title: 'Solo', matchNo: 1 }, w[0]).body, /Congratulations Sam! You won ₹10 in Solo #1/);
});

test('result push only once and only after the result is declared', () => {
  assert.equal(c.needsResultPush({ resultDeclared: false }), false);
  assert.equal(c.needsResultPush({ resultDeclared: true }), true);
  assert.equal(c.needsResultPush({ resultDeclared: true, resultNotified: true }), false);
});

test('player match: winner and loser get different messages', () => {
  const out = c.pvpMessages({ title: 'CS 1v1', winnerUid: 'a', winnerName: 'Ali', prize: 48, players: { x: { uid: 'a' }, y: { uid: 'b' } } });
  assert.equal(out.find((o) => o.uid === 'a').title, 'You won!');
  assert.match(out.find((o) => o.uid === 'b').body, /Ali won this match/);
});
