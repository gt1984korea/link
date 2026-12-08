const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseName, folderIdFrom, findAllBulletins, syncBulletins, FOLDER_MIME, addDays, isShowing, nzNow, thisWeekSunday, shouldCheck } = require('../functions/bulletin.js');

const F = (id, name) => ({ id, name, mimeType: FOLDER_MIME });
const J = (id, name, t = '2026-12-05T02:48:14.767Z') => ({ id, name, mimeType: 'image/jpeg', modifiedTime: t, imageMediaMetadata: { width: 900, height: 1200 } });

// 실제 드라이브 구조를 본뜬 트리: 2026년/{11월,12월}/{주 폴더}
const baseTree = () => ({
  root: [F('m11', '11월'), F('m12', '12월'), { id: 'x', name: '암송구절(2026년).pdf', mimeType: 'application/pdf' }],
  m11: [F('w1122', '11월22일'), F('w1129', '11월29일'), F('w1115', '11월15일')],
  m12: [F('w1206', '12월06일')],
  w1206: [J('i4', '4.jpg'), J('i10', '10.jpg'), J('i2', '2.jpg'), J('i1', '1.jpg'), J('i3', '3.jpg'),
          { id: 'p', name: '12월06일.pdf', mimeType: 'application/pdf' }],
  w1129: [J('o1', '1.jpg'), J('o2', '2.jpg')],
  w1122: [],
  w1115: [J('q1', '1.jpg')],
});
const lister = (tree) => async (id) => tree[id] || [];

test('폴더 이름에서 연·월·일을 읽는다', () => {
  assert.deepEqual(parseName('2026년'), { year: 2026, month: null, day: null });
  assert.deepEqual(parseName('12월'), { year: null, month: 12, day: null });
  assert.deepEqual(parseName('12월06일'), { year: null, month: 12, day: 6 });
});

test('드라이브 폴더 링크/ID에서 ID만 뽑는다', () => {
  assert.equal(folderIdFrom('https://drive.google.com/drive/u/0/folders/1DRmwnyvKvmcJWOiWQMerQBSCPk4euHbR'), '1DRmwnyvKvmcJWOiWQMerQBSCPk4euHbR');
  assert.equal(folderIdFrom('1DRmwnyvKvmcJWOiWQMerQBSCPk4euHbR'), '1DRmwnyvKvmcJWOiWQMerQBSCPk4euHbR');
  assert.equal(folderIdFrom("x' or 1=1"), null);
  assert.equal(folderIdFrom(''), null);
});

test('이미지가 있는 주 폴더를 모두 최신순으로, 이미지는 숫자 순으로 고른다', async () => {
  const r = await findAllBulletins({ listChildren: lister(baseTree()), rootFolderId: 'root', fallbackYear: 2026 });
  assert.deepEqual(r.map((w) => w.date), ['2026-12-06', '2026-11-29', '2026-11-15']); // 11/22는 이미지 없음
  assert.deepEqual(r[0].images.map((i) => i.name), ['1.jpg', '2.jpg', '3.jpg', '4.jpg', '10.jpg']);
});

test('연도 폴더가 루트 아래에 있으면 연도를 이름에서 읽는다', async () => {
  const t = { ...baseTree(), top: [F('y26', '2026년'), F('y27', '2027년')], y27: [F('j', '01월')], j: [F('w0103', '01월03일')], w0103: [J('n1', '1.jpg')] };
  t.y26 = t.root;
  const r = await findAllBulletins({ listChildren: lister(t), rootFolderId: 'top', fallbackYear: 2026 });
  assert.equal(r[0].date, '2027-01-03');
  assert.equal(r[1].date, '2026-12-06');
});

function deps(tree, store = {}, maxCopies) {
  const calls = { uploads: [], deleted: null, latestWrites: 0, historyWrites: 0 };
  return {
    calls,
    store,
    d: {
      rootFolderId: 'root',
      maxCopies,
      listChildren: lister(tree),
      now: () => new Date('2026-12-07T00:00:00Z'), // 뉴질랜드 월 13:00 (다음 일요일 12/13까지 유효)
      downloadFile: async (id) => Buffer.from(id),
      uploadImage: async (path) => { calls.uploads.push(path); return 'https://cdn/' + path; },
      readHistory: async () => store.items || [],
      writeHistory: async (items) => { store.items = items; calls.historyWrites += 1; },
      readLatest: async () => store.latest || null,
      writeLatest: async (b) => { store.latest = b; calls.latestWrites += 1; },
      deleteExcept: async (keep) => { calls.deleted = keep; },
    },
  };
}

test('처음 실행하면 모든 주를 복사하고 최신 주보를 메인용으로 기록한다', async () => {
  const { d, calls, store } = deps(baseTree());
  const r = await syncBulletins(d);
  assert.equal(r.status, 'updated');
  assert.equal(r.total, 3);
  assert.equal(calls.uploads.length, 5 + 2 + 1);
  assert.match(calls.uploads[0], /^bulletin\/2026-12-06\/1-\d+\.jpg$/);
  assert.deepEqual(store.items.map((i) => i.date), ['2026-12-06', '2026-11-29', '2026-11-15']);
  assert.equal(store.latest.date, '2026-12-06');
  assert.equal(store.latest.historyCount, 3);
  assert.equal(store.latest.paths, undefined); // 메인 문서엔 Storage 경로를 싣지 않음
  assert.equal(store.latest.images[0].width, 900);
  assert.deepEqual([...calls.deleted].sort(), [...calls.uploads].sort());
});

test('바뀐 것이 없으면 아무것도 쓰지 않는다', async () => {
  const first = deps(baseTree());
  await syncBulletins(first.d);
  const { d, calls } = deps(baseTree(), first.store);
  const r = await syncBulletins(d);
  assert.equal(r.status, 'unchanged');
  assert.equal(calls.uploads.length, 0);
  assert.equal(calls.historyWrites, 0);
  assert.equal(calls.latestWrites, 0);
  assert.equal(calls.deleted, null);
});

test('새 주가 생기면 그 주만 복사하고 지난 주들은 그대로 둔다', async () => {
  const first = deps(baseTree());
  await syncBulletins(first.d);
  const t = baseTree();
  t.m12.push(F('w1213', '12월13일'));
  t.w1213 = [J('z1', '1.jpg'), J('z2', '2.jpg')];
  const { d, calls, store } = deps(t, first.store);
  const r = await syncBulletins(d);
  assert.equal(r.copied, 1);
  assert.equal(calls.uploads.length, 2);
  assert.equal(store.latest.date, '2026-12-13');
  assert.equal(store.latest.historyCount, 4);
  assert.equal(store.items[1].date, '2026-12-06');
});

test('한 번에 복사할 주 수를 넘으면 최신 주부터 나눠서 채운다', async () => {
  const s1 = deps(baseTree(), {}, 2);
  const r1 = await syncBulletins(s1.d);
  assert.equal(r1.copied, 2);
  assert.equal(r1.pending, 1);
  assert.deepEqual(s1.store.items.map((i) => i.date), ['2026-12-06', '2026-11-29']);
  const s2 = deps(baseTree(), s1.store, 2);
  const r2 = await syncBulletins(s2.d);
  assert.equal(r2.copied, 1);
  assert.equal(r2.pending, 0);
  assert.deepEqual(s2.store.items.map((i) => i.date), ['2026-12-06', '2026-11-29', '2026-11-15']);
});

test('드라이브에서 아무것도 못 찾으면 기존 데이터를 지우지 않는다', async () => {
  const first = deps(baseTree());
  await syncBulletins(first.d);
  const { d, calls, store } = deps({ root: [] }, first.store);
  const r = await syncBulletins(d);
  assert.equal(r.status, 'none');
  assert.equal(calls.deleted, null);
  assert.equal(store.items.length, 3);
});

// ── 노출 기간 · 확인 시점 · 푸시 ──
test('날짜 더하기는 월·연도를 넘어도 맞다', () => {
  assert.equal(addDays('2026-12-06', -2), '2026-12-04');
  assert.equal(addDays('2027-01-01', -2), '2026-12-30');
  assert.equal(addDays('2026-02-27', 2), '2026-03-01');
});

test('주보는 그 주 금·토·일에만 표시된다', () => {
  assert.equal(isShowing('2026-12-06', '2026-12-03'), false); // 목
  assert.equal(isShowing('2026-12-06', '2026-12-04'), true);  // 금
  assert.equal(isShowing('2026-12-06', '2026-12-05'), true);  // 토
  assert.equal(isShowing('2026-12-06', '2026-12-06'), true);  // 일
  assert.equal(isShowing('2026-12-06', '2026-12-07'), false); // 월
  assert.equal(isShowing('', '2026-12-06'), false);
});

test('뉴질랜드 현지 날짜·요일·시각을 계산한다 (서머타임 NZDT +13)', () => {
  // 2026-12-04 04:30Z = 뉴질랜드 금요일 17:30
  assert.deepEqual(nzNow(new Date('2026-12-04T04:30:00Z')), { today: '2026-12-04', weekday: 5, hour: 17, minute: 30 });
  // 2026-12-06 11:30Z = 뉴질랜드 월요일 00:30
  assert.deepEqual(nzNow(new Date('2026-12-06T11:30:00Z')), { today: '2026-12-07', weekday: 1, hour: 0, minute: 30 });
});

test('금·토·일이면 이번 주 일요일 날짜, 다른 요일은 없음', () => {
  assert.equal(thisWeekSunday({ today: '2026-12-04', weekday: 5 }), '2026-12-06');
  assert.equal(thisWeekSunday({ today: '2026-12-05', weekday: 6 }), '2026-12-06');
  assert.equal(thisWeekSunday({ today: '2026-12-06', weekday: 0 }), '2026-12-06');
  assert.equal(thisWeekSunday({ today: '2026-12-08', weekday: 2 }), null);
});

test('예약 실행은 토 15시부터 일요일까지, 주보가 안정되고 푸시까지 끝나면 멈춘다', () => {
  const sat = (hour) => ({ today: '2026-12-05', weekday: 6, hour });
  const lastWeek = { date: '2026-11-29', complete: true, syncedAt: 0 };
  const now = Date.parse('2026-12-05T05:00:00Z');
  const fresh = now - 10 * 60 * 1000;      // 10분 전에 가져옴
  const stable = now - 2 * 60 * 60 * 1000; // 2시간 전에 가져온 뒤 변화 없음
  const done = { date: '2026-12-06', complete: true, syncedAt: stable };
  assert.equal(shouldCheck({ today: '2026-12-04', weekday: 5, hour: 17 }, lastWeek, '2026-11-29', now), false); // 금요일엔 확인 안 함
  assert.equal(shouldCheck(sat(14), lastWeek, '2026-11-29', now), false);
  assert.equal(shouldCheck(sat(15), lastWeek, '2026-11-29', now), true);
  assert.equal(shouldCheck({ today: '2026-12-06', weekday: 0, hour: 9 }, lastWeek, '2026-11-29', now), true); // 토요일에 못 찾으면 일요일에도
  assert.equal(shouldCheck(sat(17), done, '2026-12-06', now), false);                                    // 다 끝남 → 멈춤
  assert.equal(shouldCheck(sat(17), { ...done, syncedAt: fresh }, '2026-12-06', now), true);            // 올리는 중일 수 있음 → 계속
  assert.equal(shouldCheck(sat(17), { ...done, complete: false }, '2026-12-06', now), true);            // 지난 주보 채우기 남음
  assert.equal(shouldCheck(sat(17), done, '2026-11-29', now), true);                                     // 이번 주 푸시 아직
  assert.equal(shouldCheck({ today: '2026-12-08', weekday: 2, hour: 17 }, null, null, now), false);
  assert.equal(shouldCheck(sat(17), null, null, now), true);
});

// notifyBulletin과 같은 동작: 같은 날짜면 보내지 않고(false), 보낸 뒤에만 기록. failTimes만큼 발송 실패.
function fakeNotifier(failTimes = 0) {
  const n = { sent: [], notifiedDate: null, failTimes };
  n.fn = async (b) => {
    if (n.notifiedDate === b.date) return false;
    if (n.failTimes > 0) { n.failTimes -= 1; throw new Error('FCM 일시 오류'); }
    n.sent.push(b.date);
    n.notifiedDate = b.date;
    return true;
  };
  return n;
}
const SAT_1730 = () => new Date('2026-12-05T04:30:00Z'); // 뉴질랜드 토 17:30 (보통 이때쯤 올라옴)
const SAT_1830 = () => new Date('2026-12-05T05:30:00Z'); // 1시간 뒤
const SAT_1900 = () => new Date('2026-12-05T06:00:00Z');

test('새 주보는 1시간 동안 바뀌지 않은 뒤에 한 번만 푸시한다', async () => {
  const n = fakeNotifier();
  const s1 = deps(baseTree());
  Object.assign(s1.d, { now: SAT_1730, notify: n.fn });
  assert.equal((await syncBulletins(s1.d)).notified, false); // 방금 가져옴 → 아직 올리는 중일 수 있음
  const s2 = deps(baseTree(), s1.store);
  Object.assign(s2.d, { now: SAT_1830, notify: n.fn });
  assert.equal((await syncBulletins(s2.d)).notified, true);
  const s3 = deps(baseTree(), s2.store);
  Object.assign(s3.d, { now: SAT_1900, notify: n.fn });
  assert.equal((await syncBulletins(s3.d)).notified, false);
  assert.deepEqual(n.sent, ['2026-12-06']);
});

test('이미지가 더 올라오면 푸시를 다시 1시간 미룬다 (반만 올라온 주보로 푸시하지 않음)', async () => {
  const n = fakeNotifier();
  const t = baseTree();
  t.w1206 = [J('i1', '1.jpg'), J('i2', '2.jpg')];
  const s1 = deps(t);
  Object.assign(s1.d, { now: SAT_1730, notify: n.fn });
  await syncBulletins(s1.d);
  const t2 = baseTree(); // 3·4장이 18:20에 추가됨
  const s2 = deps(t2, s1.store);
  Object.assign(s2.d, { now: () => new Date('2026-12-05T05:20:00Z'), notify: n.fn });
  assert.equal((await syncBulletins(s2.d)).notified, false);
  const s3 = deps(t2, s2.store);
  Object.assign(s3.d, { now: () => new Date('2026-12-05T06:30:00Z'), notify: n.fn });
  assert.equal((await syncBulletins(s3.d)).notified, true);
  assert.equal(s3.store.latest.images.length, 5);
});

test('푸시가 실패하면 다음 실행에서 다시 보낸다', async () => {
  const n = fakeNotifier(1);
  const s1 = deps(baseTree());
  Object.assign(s1.d, { now: SAT_1730, notify: n.fn });
  await syncBulletins(s1.d);
  const s2 = deps(baseTree(), s1.store);
  Object.assign(s2.d, { now: SAT_1830, notify: n.fn });
  const r2 = await syncBulletins(s2.d);
  assert.equal(r2.status, 'unchanged'); // 푸시 실패해도 동기화는 성공
  assert.equal(r2.notified, false);
  const s3 = deps(baseTree(), s2.store);
  Object.assign(s3.d, { now: SAT_1900, notify: n.fn });
  assert.equal((await syncBulletins(s3.d)).notified, true);
  assert.deepEqual(n.sent, ['2026-12-06']);
});

test('표시 기간 전에 미리 가져왔어도 기간이 되면 푸시한다', async () => {
  const n = fakeNotifier();
  const s1 = deps(baseTree());
  Object.assign(s1.d, { now: () => new Date('2026-12-02T22:00:00Z'), notify: n.fn }); // 뉴질랜드 목요일
  assert.equal((await syncBulletins(s1.d)).notified, false);
  const s2 = deps(baseTree(), s1.store);
  Object.assign(s2.d, { now: SAT_1730, notify: n.fn });
  assert.equal((await syncBulletins(s2.d)).notified, true);
  assert.deepEqual(n.sent, ['2026-12-06']);
});

test('표시 기간이 아닌 날 동기화(지난 주보 채우기 등)는 푸시하지 않는다', async () => {
  const n = fakeNotifier();
  const s = deps(baseTree());
  Object.assign(s.d, { now: () => new Date('2026-12-08T04:30:00Z'), notify: n.fn }); // 뉴질랜드 화요일
  const r = await syncBulletins(s.d);
  assert.equal(r.notified, false);
  assert.deepEqual(n.sent, []);
  assert.equal(s.store.latest.complete, true);
});

test('루트가 연도 폴더면 그 이름의 연도를 쓴다 (해가 바뀌어도 2026년 주보는 2026)', async () => {
  const s = deps(baseTree());
  Object.assign(s.d, { rootName: '2026년', now: () => new Date('2027-01-02T00:00:00Z') });
  await syncBulletins(s.d);
  assert.deepEqual(s.store.items.map((i) => i.date), ['2026-12-06', '2026-11-29', '2026-11-15']);
});

test('연도를 알 수 없으면 UTC가 아닌 뉴질랜드 연도를 쓴다', async () => {
  const s = deps({ root: [F('w0101', '01월01일')], w0101: [J('y1', '1.jpg')] });
  s.d.now = () => new Date('2026-12-31T12:00:00Z'); // UTC로는 2026년, 뉴질랜드는 2027-01-01 01:00
  await syncBulletins(s.d);
  assert.equal(s.store.items[0].date, '2027-01-01');
});

test('최근 5주(약 한 달)만 보관하고 오래된 주는 목록과 Storage에서 지운다', async () => {
  const t = baseTree();
  t.m10 = [F('w1025', '10월25일'), F('w1018', '10월18일')];
  t.root.push(F('m10', '10월'));
  t.w1025 = [J('a1', '1.jpg')];
  t.w1018 = [J('b1', '1.jpg')];
  t.m11.push(F('w1108', '11월08일'));
  t.w1108 = [J('c1', '1.jpg')];
  // 드라이브엔 6주(12/06, 11/29, 11/15, 11/08, 10/25, 10/18) → 10/18은 보관 안 함
  const first = deps(t);
  const r = await syncBulletins(first.d);
  assert.equal(r.total, 5);
  assert.deepEqual(first.store.items.map((i) => i.date), ['2026-12-06', '2026-11-29', '2026-11-15', '2026-11-08', '2026-10-25']);
  assert.equal(first.store.latest.historyCount, 5);
  assert.ok(first.calls.uploads.every((p) => !p.includes('2026-10-18')));
  // 새 주(12/13)가 생기면 가장 오래된 10/25가 빠지고 그 파일도 정리 대상에서 제외(=삭제)된다
  t.m12.push(F('w1213', '12월13일'));
  t.w1213 = [J('z1', '1.jpg')];
  const second = deps(t, first.store);
  await syncBulletins(second.d);
  assert.deepEqual(second.store.items.map((i) => i.date), ['2026-12-13', '2026-12-06', '2026-11-29', '2026-11-15', '2026-11-08']);
  assert.ok(second.calls.deleted.every((p) => !p.includes('2026-10-25')));
  assert.ok(second.calls.deleted.some((p) => p.includes('2026-11-08')));
});

test('연도 없는 폴더가 2주 넘게 미래가 되면 작년으로 본다 (1월에 "12월27일")', async () => {
  const s = deps({ root: [F('m12', '12월'), F('m01', '1월')], m12: [F('w1227', '12월27일')], m01: [F('w0103', '1월03일')],
    w1227: [J('a1', '1.jpg')], w0103: [J('b1', '1.jpg')] });
  s.d.now = () => new Date('2027-01-02T00:00:00Z'); // 뉴질랜드 2027-01-02
  await syncBulletins(s.d);
  assert.deepEqual(s.store.items.map((i) => i.date), ['2027-01-03', '2026-12-27']);
});

test('루트를 여러 개(2027년·2026년) 주면 함께 훑어 해가 바뀌어도 지난 주보가 이어진다', async () => {
  const t = { ...baseTree(), y27: [F('j', '1월')], j: [F('w0103', '1월03일')], w0103: [J('n1', '1.jpg')] };
  const s = deps(t);
  Object.assign(s.d, { roots: [{ id: 'y27', name: '2027년' }, { id: 'root', name: '2026년' }], now: () => new Date('2027-01-02T00:00:00Z') });
  await syncBulletins(s.d);
  assert.deepEqual(s.store.items.map((i) => i.date), ['2027-01-03', '2026-12-06', '2026-11-29', '2026-11-15']);
});

test('시간 한도(shouldStop)에 닿으면 남은 주는 다음 실행으로 미룬다 (최소 1주는 복사)', async () => {
  const s1 = deps(baseTree());
  s1.d.shouldStop = () => true;
  const r1 = await syncBulletins(s1.d);
  assert.equal(r1.copied, 1);
  assert.equal(r1.pending, 2);
  assert.equal(s1.store.latest.complete, false);
  const s2 = deps(baseTree(), s1.store);
  const r2 = await syncBulletins(s2.d);
  assert.equal(r2.pending, 0);
  assert.equal(s2.store.latest.complete, true);
});

test('이번 일요일보다 뒤 날짜 폴더(미리 만든 다음 주 폴더)는 최신으로 쓰지 않는다', async () => {
  const t = baseTree();
  t.m12.push(F('w1213', '12월13일'));
  t.w1213 = [J('z1', '1.jpg')];
  const s = deps(t);
  s.d.now = () => new Date('2026-12-06T00:00:00Z'); // 뉴질랜드 일 13:00 — 12/06 주보 사용 중
  await syncBulletins(s.d);
  assert.equal(s.store.latest.date, '2026-12-06');
  assert.ok(s.calls.uploads.every((p) => !p.includes('2026-12-13')));
});

test('이미지가 추가돼 다시 복사할 때 바뀌지 않은 이미지는 다시 올리지 않고 기존 URL(토큰)을 유지한다', async () => {
  const t = baseTree();
  t.w1206 = [J('i1', '1.jpg'), J('i2', '2.jpg')];
  const s1 = deps(t);
  await syncBulletins(s1.d);
  const before = s1.store.latest.images.map((i) => i.url);
  const t2 = baseTree();
  t2.w1206 = [J('i1', '1.jpg'), J('i2', '2.jpg'), J('i3', '3.jpg')];
  const s2 = deps(t2, s1.store);
  await syncBulletins(s2.d);
  assert.equal(s2.calls.uploads.length, 1); // 3.jpg만
  assert.deepEqual(s2.store.latest.images.slice(0, 2).map((i) => i.url), before);
  assert.equal(s2.store.latest.images.length, 3);
  assert.equal(s2.calls.deleted.length, 3 + 2 + 1); // 유지 목록에 기존 경로가 그대로 있음
});

test('다 끝난 뒤에도 일요일까지 매시 정각에는 확인한다 (나중에 고친 이미지 반영)', () => {
  const now = Date.parse('2026-12-05T08:00:00Z');
  const done = { date: '2026-12-06', complete: true, syncedAt: now - 3 * 3600e3 };
  assert.equal(shouldCheck({ today: '2026-12-05', weekday: 6, hour: 21, minute: 30 }, done, '2026-12-06', now), false);
  assert.equal(shouldCheck({ today: '2026-12-05', weekday: 6, hour: 21, minute: 0 }, done, '2026-12-06', now), true);
  assert.equal(shouldCheck({ today: '2026-12-06', weekday: 0, hour: 8, minute: 0 }, done, '2026-12-06', now), true);
  assert.equal(shouldCheck({ today: '2026-12-07', weekday: 1, hour: 8, minute: 0 }, done, '2026-12-06', now), false);
});

test('푸시 실패는 warn으로 알린다', async () => {
  const warned = [];
  const s = deps(baseTree());
  Object.assign(s.d, {
    now: () => new Date('2026-12-04T22:00:00Z'), // 뉴질랜드 토 11:00에 복사
    notify: async () => { throw new Error('FCM 오류'); },
    warn: (m) => warned.push(m),
  });
  await syncBulletins(s.d); // 방금 복사 → 아직 안정 전, 푸시 안 함
  assert.deepEqual(warned, []);
  const s2 = deps(baseTree(), s.store);
  Object.assign(s2.d, { now: () => new Date('2026-12-05T00:00:00Z') /* 2시간 뒤 */, notify: s.d.notify, warn: s.d.warn });
  const r = await syncBulletins(s2.d);
  assert.equal(r.notified, false);
  assert.deepEqual(warned, ['주보 푸시 실패']);
});
