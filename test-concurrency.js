'use strict';

const assert = require('node:assert/strict');
const BASE = process.env.TEST_URL || 'http://127.0.0.1:3000';

async function req(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function run() {
  console.log(`Testing JariKok server at ${BASE} ...`);

  // 1. Health & time
  const health = await req('/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);

  // 2. Create a scheduled room (opens in 1s)
  const createScheduled = await req('/api/rooms', {
    method: 'POST',
    body: JSON.stringify({
      title: '동시성 검증 방',
      rows: 3,
      cols: 3,
      disabledSeats: ['B2'],
      openDelaySeconds: 2,
      allowChange: true,
      allowDuplicateNames: false,
      adminPin: '9999',
    }),
  });
  assert.equal(createScheduled.status, 201);
  const code = createScheduled.json.room.code;
  const adminToken = createScheduled.json.adminToken;
  console.log(`Created test room: ${code}`);

  // 3. Early claim before openAt must fail with 425
  const early = await req(`/api/rooms/${code}/claim`, {
    method: 'POST',
    body: JSON.stringify({
      seatId: 'A1',
      name: '조기시도',
      sessionToken: 'tok_early_00000001',
    }),
  });
  assert.equal(early.status, 425, `Expected 425 before open, got ${early.status}`);

  // 4. Claiming disabled aisle seat must fail (after opening)
  const openRes = await req(`/api/rooms/${code}/settings`, {
    method: 'PATCH',
    headers: { 'X-Admin-Token': adminToken },
    body: JSON.stringify({ openDelaySeconds: 0, locked: false }),
  });
  assert.equal(openRes.status, 200);

  const aisleClaim = await req(`/api/rooms/${code}/claim`, {
    method: 'POST',
    body: JSON.stringify({
      seatId: 'B2',
      name: '통로시도',
      sessionToken: 'tok_aisle_00000001',
    }),
  });
  assert.equal(aisleClaim.status, 404);

  // 5. 25 simultaneous racers trying to claim A1 at the exact same time!
  const racers = Array.from({ length: 25 }, (_, i) =>
    req(`/api/rooms/${code}/claim`, {
      method: 'POST',
      body: JSON.stringify({
        seatId: 'A1',
        name: `참가자${i + 1}`,
        sessionToken: `tok_racer_${String(i + 1).padStart(8, '0')}`,
      }),
    })
  );
  const results = await Promise.all(racers);
  const winners = results.filter((r) => r.status === 200);
  const conflicts = results.filter((r) => r.status === 409);

  assert.equal(winners.length, 1, `Expected exactly 1 winner, got ${winners.length}`);
  assert.equal(conflicts.length, 24, `Expected 24 conflicts, got ${conflicts.length}`);
  assert.equal(winners[0].json.occupant.seq, 1);
  console.log(`Race test passed: 1 winner (${winners[0].json.occupant.name}), 24 conflicts (409)`);

  // 6. Duplicate name rejected
  const dup = await req(`/api/rooms/${code}/claim`, {
    method: 'POST',
    body: JSON.stringify({
      seatId: 'A2',
      name: winners[0].json.occupant.name,
      sessionToken: 'tok_dup_00000001',
    }),
  });
  assert.equal(dup.status, 409);

  // 7. Unauthorized release rejected
  const badRelease = await req(`/api/rooms/${code}/release`, {
    method: 'POST',
    body: JSON.stringify({
      seatId: 'A1',
      sessionToken: 'tok_hacker_00000001',
    }),
  });
  assert.equal(badRelease.status, 403);

  // 8. Atomic swap keeps winner's seat safe if target is free
  const winnerIdx = results.findIndex((r) => r.status === 200) + 1;
  const winnerToken = `tok_racer_${String(winnerIdx).padStart(8, '0')}`;
  const swap = await req(`/api/rooms/${code}/claim`, {
    method: 'POST',
    body: JSON.stringify({
      seatId: 'C3',
      name: `참가자${winnerIdx}`,
      sessionToken: winnerToken,
    }),
  });
  assert.equal(swap.status, 200);
  assert.equal(swap.json.previousSeatId, 'A1');
  assert.equal(swap.json.seatId, 'C3');
  assert.equal(swap.json.room.seats.A1.occupant, null);
  assert.ok(swap.json.room.seats.C3.occupant);

  // 9. Admin lock prevents claiming
  await req(`/api/rooms/${code}/settings`, {
    method: 'PATCH',
    headers: { 'X-Admin-Token': adminToken },
    body: JSON.stringify({ locked: true }),
  });
  const lockedTry = await req(`/api/rooms/${code}/claim`, {
    method: 'POST',
    body: JSON.stringify({ seatId: 'A1', name: '잠금테스트', sessionToken: 'tok_lock_00000001' }),
  });
  assert.equal(lockedTry.status, 423);

  // 10. CSV export works and includes UTF-8 BOM + Korean header
  const csv = await req(`/api/rooms/${code}/export?token=${encodeURIComponent(adminToken)}`);
  assert.equal(csv.status, 200);
  assert.ok(csv.text.includes('순번,좌석,상태,이름,선점시각'));
  assert.ok(csv.text.includes('C3'));

  // 11. Unauthorized admin action rejected
  const badAdmin = await req(`/api/rooms/${code}/reset`, {
    method: 'POST',
    headers: { 'X-Admin-Pin': '0000' },
  });
  assert.equal(badAdmin.status, 401);

  // 12. Admin reset clears all seats
  const reset = await req(`/api/rooms/${code}/reset`, {
    method: 'POST',
    headers: { 'X-Admin-Token': adminToken },
  });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.room.stats.taken, 0);

  console.log('ALL TESTS PASSED!');
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
