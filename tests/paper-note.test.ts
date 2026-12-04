import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Hub, parseCommand} from '../server/hub.js';
import * as E from '../server/engine.js';
import {SqliteStore} from '../server/store.js';
import {FixtureCards, cards, session} from './fixtures.js';
import type {Phase} from '../shared/types.js';

function startRoom() {
  const room = E.createRoom('ABCDEF', 'a', '甲', {mode: 'random', attempts: 3, itemCards: false});
  E.join(room, 'b', '乙');
  E.join(room, 'c', '丙');
  room.players.forEach(p => { p.ready = true; });
  E.startRound(room, cards);
  E.join(room, 'late', '旁观者');
  return room;
}

test('paper notes validate phase, round, membership and trimmed Unicode length before using the allowance', () => {
  const r = startRoom();
  const send = (sender: string, target: string, text = '提示', setupId = r.setupId) =>
    E.sendPaperNote(r, sender, target, setupId, text);
  const before = structuredClone(r);
  for (const phase of ['lobby', 'setting', 'drawing', 'round-end', 'match-end', 'closed'] as Phase[]) {
    r.phase = phase;
    assert.throws(() => send('b', 'a'));
  }
  r.phase = 'guessing';
  for (const [sender, target] of [['b', 'b'], ['late', 'a'], ['a', 'late'], ['b', 'missing'], ['missing', 'b']]) {
    assert.throws(() => send(sender, target));
  }
  assert.throws(() => send('b', 'a', '提示', randomUUID()));
  for (const text of ['', ' \n ', '😊'.repeat(51)]) assert.throws(() => send('b', 'a', text));
  assert.deepEqual(r, before);

  delete r.paperNoteSenders; // Room saved before this feature was installed.
  assert.notEqual(r.turnPlayerId, 'b');
  const text = '😊'.repeat(49) + '龙';
  const otherView = E.view(r, 'c', new Set());
  send('b', 'a', '  ' + text + ' ');
  const message = r.chat.at(-1)!;
  assert.deepEqual(message, {id: message.id, time: message.time, name: '房间消息', system: true,
    text: `一名匿名玩家偷偷给甲塞了一张小纸条："${text}"`});
  for (const id of ['a', 'b', 'c', 'late']) {
    const snapshot = E.view(r, id, new Set());
    assert.deepEqual(snapshot.chat.at(-1), message);
    assert.equal(snapshot.myPaperNoteSent, id === 'b');
  }
  assert.deepEqual(E.view(r, 'c', new Set()), {...otherView, chat: [...otherView.chat, message]});
  assert.throws(() => send('b', 'c'), /已投递/);
  send('a', 'b');
  assert(r.players.filter(p => p.id !== 'late').every(p => p.reactionAllowance === 100));
  E.finishRound(r);
  assert(!JSON.stringify(E.view(r, 'a', new Set()).history).includes('paperNote'));
  E.returnToLobby(r);
  r.players.forEach(p => { p.ready = true; });
  E.startRound(r, cards);
  assert.equal(E.view(r, 'b', new Set()).myPaperNoteSent, false);
  send('b', 'late');
});

test('finished participants may send until they leave, and rejoining puts them in the waiting group', () => {
  const r = startRoom();
  r.entries[1].status = 'solved';
  r.entries[2].status = 'failed';
  E.sendPaperNote(r, 'c', 'b', r.setupId, '提示');
  E.leave(r, 'b', new Set(['a', 'c']));
  assert.throws(() => E.sendPaperNote(r, 'a', 'b', r.setupId, '提示'));
  E.join(r, 'b', '乙');
  assert(E.view(r, 'b', new Set()).players.find(p => p.id === 'b')?.waiting);
  assert.throws(() => E.sendPaperNote(r, 'b', 'a', r.setupId, '提示'));
  assert.throws(() => E.sendPaperNote(r, 'a', 'b', r.setupId, '提示'));
});

test('paper note commands persist once across concurrent requests, retries and hub restarts', async () => {
  const store = new SqliteStore(':memory:');
  const room = startRoom();
  await store.saveRoom(room);
  let hub = new Hub(store, new FixtureCards());
  try {
    await hub.init();
    const body = {id: randomUUID(), type: 'send-paper-note', targetPlayerId: 'b', setupId: room.setupId, text: '龙族'};
    const command = parseCommand({...body, senderPlayerId: 'c'});
    assert.deepEqual(command, body);
    assert.throws(() => parseCommand({...body, setupId: undefined}));
    assert.throws(() => parseCommand({...body, text: 123}));
    const sender = session('a');
    const results = await Promise.allSettled([
      hub.handle(sender, command), hub.handle(sender, command), hub.handle(sender, {...command, id: randomUUID()}),
    ]);
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'rejected']);
    await hub.close();
    hub = new Hub(store, new FixtureCards());
    await hub.init();
    await hub.handle(sender, command);
    await assert.rejects(hub.handle(sender, {...command, id: randomUUID()}), /已投递/);
    const restored = hub.roomFor('a')!;
    assert(E.view(restored, 'a', new Set()).myPaperNoteSent);
    assert.equal(restored.chat.filter(m => m.text.includes('塞了一张小纸条')).length, 1);
  } finally {
    await hub.close();
    await store.close();
  }
});
