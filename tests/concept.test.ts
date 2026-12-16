import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as E from '../server/engine.js';
import { Hub, parseCommand } from '../server/hub.js';
import { SqliteStore } from '../server/store.js';
import { cards, FixtureCards, session } from './fixtures.js';
import type { RoomState, VoteChoice } from '../shared/types.js';

const online = new Set(['a', 'b', 'c', 'd', 'spectator']);
const settings = { mode: 'custom', textMode: true, attempts: 2 } as const;
function setup(count = 3) {
  const r = E.createRoom('ABCDEF', 'a', 'a', settings);
  for (const id of ['b', 'c', 'd'].slice(0, count - 1)) E.join(r, id, id);
  r.players.forEach(p => p.ready = true);
  E.startRound(r);
  return r;
}
function playing(count = 3) {
  const r = setup(count);
  for (const p of r.players) E.submitConcept(r, p.id, '概念' + p.id, r.setupId);
  return r;
}
function pending(count = 3) {
  const r = playing(count);
  E.guessConcept(r, 'a', '猜测', r.turnId, online);
  return r;
}
const view = (r: RoomState, id = 'a') => E.view(r, id, online);

test('concept settings, boundary validation and private setup survive switching question types', () => {
  assert.throws(() => E.createRoom('ABCDEF', 'a', 'a', { ...settings, mode: 'random' }), /仅支持好友/);
  const r = setup();
  assert.equal(r.settings.itemCards, false);
  assert.throws(() => E.submitCard(r, 'a', cards[0], r.setupId), /文字/);
  for (const invalid of [' ', '\u200b', 'a\nb', '字'.repeat(21)]) {
    assert.throws(() => E.submitConcept(r, 'a', invalid, r.setupId), /1～20/);
  }
  const concept = '🃏'.repeat(20);
  E.submitConcept(r, 'a', ' ' + concept + ' ', r.setupId);
  assert.equal(view(r).mySubmittedConcept, concept);
  assert(!JSON.stringify(view(r, 'b')).includes(concept));
  const setupId = r.setupId;
  E.leave(r, 'c', online);
  assert(r.entries.every(e => !e.concept && !e.submitted));
  assert.throws(() => E.submitConcept(r, 'a', '旧', setupId));
  E.submitConcept(r, 'a', '一', r.setupId);
  E.submitConcept(r, 'b', '二', r.setupId);
  assert.throws(() => E.guess(r, 'a', cards[0], r.turnId), /文字/);
  assert.throws(() => E.guessConcept(r, 'a', '字'.repeat(21), r.turnId, online));
  for (let i = 0; i < 6; i++) E.skip(r, r.turnPlayerId!, r.turnId);
  assert(r.entries.every(e => !e.itemCards?.length));
  E.finishRound(r);
  E.returnToLobby(r);
  r.players[1].ready = true;
  E.updateSettings(r, { ...settings, textMode: false, itemCards: false });
  assert(!r.players[1].ready);
  r.players[1].ready = true;
  E.startRound(r);
  assert.throws(() => E.submitConcept(r, 'a', '旧', r.setupId));
  E.submitCard(r, 'a', cards[0], r.setupId);
  E.submitCard(r, 'b', cards[1], r.setupId);
  assert.throws(() => E.guessConcept(r, 'b', '旧', r.turnId, online));
});

test('only eligible voters at submission participate, even when the guess is an exact match', () => {
  const r = playing(4);
  E.join(r, 'spectator', '观战');
  E.guessConcept(r, 'a', '概念d', r.turnId, new Set(['b', 'c', 'spectator']));
  assert.deepEqual(view(r).vote?.pendingIds, ['b', 'c']);
  for (const id of ['a', 'spectator', 'd']) assert.throws(() => E.castVote(r, id, 'correct', r.turnId));
  E.castVote(r, 'b', 'wrong', r.turnId);
  assert.throws(() => E.castVote(r, 'b', 'correct', r.turnId));
  assert(!E.canSkipTurn(r));
  assert.throws(() => E.skip(r, 'a', r.turnId));
  assert.throws(() => E.skip(r, 'admin', r.turnId, true));
  assert.throws(() => E.giveUp(r, 'a', r.turnId));
  assert.throws(() => E.guessConcept(r, 'a', '重复', r.turnId, online));
  assert.throws(() => E.endVote(r, 'a', r.turnId));
  assert.throws(() => E.endVote(r, 'c', r.turnId));
  assert.equal(r.entries[0].attempts, 2);
  E.castVote(r, 'c', 'correct', r.turnId);
  assert.equal(r.entries[0].attempts, 1);
  assert.equal(r.turnPlayerId, 'b');
});

test('zero voters, ties, close majorities and vetoes settle once and preserve score rules', () => {
  const cases: [VoteChoice[], boolean][] = [
    [[], true], [['close'], false], [['correct', 'close'], true],
    [['correct', 'close', 'close'], false], [['correct', 'correct', 'wrong'], false],
  ];
  for (const [choices, solved] of cases) {
    const r = playing(4);
    const ids = ['b', 'c', 'd'].slice(0, choices.length);
    const turn = r.turnId;
    E.guessConcept(r, 'a', '别称', turn, new Set(ids));
    choices.forEach((choice, i) => E.castVote(r, ids[i], choice, turn));
    assert.equal(r.vote, undefined);
    assert.equal(r.entries[0].status, solved ? 'solved' : 'playing');
    assert.equal(r.players[0].score, solved ? 1000 : 0);
    assert.equal(r.entries[0].attempts, 1);
    assert.throws(() => E.castVote(r, 'b', 'correct', turn));
    if (!solved) assert(!JSON.stringify(view(r)).includes('概念d'));
  }
});

test('voter departures keep existing votes, replace missing votes, or end a two-person game first', () => {
  const r = pending(4);
  E.castVote(r, 'b', 'wrong', r.turnId);
  E.leave(r, 'b', online);
  E.leave(r, 'c', online, '房主');
  E.castVote(r, 'd', 'correct', r.turnId);
  assert.match(r.chat.at(-1)!.text, /正确 2 .*错误 1/);
  const three = pending();
  E.leave(three, 'b', online);
  E.castVote(three, 'c', 'close', three.turnId);
  assert.equal(three.players[0].score, 1000);
  const two = pending(2);
  E.join(two, 'spectator', '观战');
  E.leave(two, 'b', online, '管理员');
  assert.equal(two.phase, 'round-end');
  assert.equal(two.vote, undefined);
  assert.equal(two.players[0].score, 0);
  assert.equal(two.entries[0].attempts, 2);
  const left = pending();
  E.leave(left, 'a', online);
  assert.equal(left.vote, undefined);
  assert.equal(left.turnPlayerId, 'b');
});

test('pending votes restore after restart without exposing ballots, host transfer changes control', async () => {
  const r = pending(4);
  E.join(r, 'spectator', '观战');
  E.castVote(r, 'b', 'correct', r.turnId);
  const store = new SqliteStore(':memory:');
  const hub = new Hub(store, new FixtureCards());
  try {
    await store.saveRoom(r);
    await hub.init();
    const restored = hub.roomFor('a')!;
    assert.equal(restored.settings.textMode, true);
    assert.deepEqual(restored.vote, r.vote);
    const snapshot = E.view(restored, 'a', new Set(['a']));
    assert.deepEqual(snapshot.vote, { guess: '猜测', voterIds: ['b', 'c', 'd'], pendingIds: ['c', 'd'] });
    assert(!JSON.stringify(snapshot).includes('概念d'));
    assert.equal(view(restored, 'b').players[0].concept, '概念d');
    restored.hostId = 'spectator';
    await hub.handle(session('spectator'), parseCommand({ type: 'end-vote', id: randomUUID(), turnId: r.turnId }));
    const result = hub.roomFor('a')!;
    assert.equal(result.vote, undefined);
    assert.equal(result.entries[0].attempts, 1);
    assert.match(result.chat.at(-1)!.text, /正确 1 .*错误 2/);
    assert.throws(() => parseCommand({ type: 'vote', id: randomUUID(), turnId: r.turnId, choice: 'other' }));
  } finally {
    await hub.close();
    await store.close();
  }
});

test('host failover during a vote does not delete offline ballots or grant a second vote', async () => {
  const r = pending();
  const store = new SqliteStore(':memory:');
  const hub = new Hub(store, new FixtureCards(), 0);
  try {
    await store.saveRoom(r);
    await hub.init();
    hub.online = () => new Set(['b']);
    await hub.transferOfflineHosts();
    const active = hub.roomFor('b')!;
    assert.equal(active.hostId, 'b');
    assert.deepEqual(view(active, 'b').vote?.pendingIds, ['b', 'c']);
    const vote = (id: string) => hub.handle(session(id), { id: randomUUID(), type: 'vote', choice: 'correct', turnId: r.turnId });
    await vote('b');
    await assert.rejects(vote('b'), /投过票/);
    hub.online = () => new Set(['b', 'c']);
    const results = await Promise.allSettled([
      vote('c'),
      hub.handle(session('b'), { id: randomUUID(), type: 'end-vote', turnId: r.turnId }),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const saved: RoomState = (await store.loadRooms())[0];
    assert.equal(saved.chat.filter(m => m.kind?.startsWith('guess-')).length, 1);
    assert.equal(saved.entries[0].attempts, 1);
    assert.equal(saved.players[0].score, 1000);
    assert.equal(saved.vote, undefined);
  } finally {
    await hub.close();
    await store.close();
  }
});
