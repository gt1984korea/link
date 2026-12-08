/* 주보 자동 동기화 (구글 드라이브 → Firebase Storage → Firestore)
 *
 * 드라이브 구조(교회 계정 소유, 매주 동일):
 *   2026년/            ← 루트(기본값 DEFAULT_ROOT_FOLDER_ID, systemConfig/bulletin.rootFolderId 로 교체 가능)
 *     12월/
 *       12월06일/      ← "주 폴더": 1.jpg 2.jpg 3.jpg 4.jpg + pdf/docx
 *
 * 이름에서 연·월·일을 읽어 "이미지가 들어 있는" 주 폴더를 모두 찾는다(이미지 없는 폴더는 건너뜀 —
 * 주 폴더가 먼저 만들어지고 이미지가 나중에 올라오는 경우가 있음).
 * 결과:
 *   site/bulletins.items      = 최근 KEEP_WEEKS주 주보 목록(최신순) — "지난 주보" 화면이 필요할 때만 읽음
 *   site/memoryVerse.bulletin = 최신 1개 + historyCount — 메인 화면이 실시간 구독
 * 보관은 최근 KEEP_WEEKS주(약 한 달)만. 그보다 오래된 주는 목록에서 빠지고 Storage 이미지도 지운다
 * (드라이브 원본은 그대로). 처음엔 한 번에 MAX_COPIES_PER_RUN 주씩 나눠 복사한다(최신 주부터).
 * 외부 의존성(드라이브/Storage/Firestore)은 모두 주입받아 오프라인 테스트가 가능하다.
 */
const DEFAULT_ROOT_FOLDER_ID = '1DRmwnyvKvmcJWOiWQMerQBSCPk4euHbR'; // 드라이브 "2026년" 폴더
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const MAX_DEPTH = 4;
const MAX_IMAGES = 10;
const MAX_COPIES_PER_RUN = 12;
const KEEP_WEEKS = 5; // 이번 주 + 지난 4주 ≈ 한 달 (주보 1주 ≈ 1MB)

// "2026년" → {year:2026}, "12월" → {month:12}, "12월06일" → {month:12, day:6}
function parseName(name) {
  const s = String(name || '');
  const y = s.match(/(\d{4})\s*년/);
  const m = s.match(/(\d{1,2})\s*월/);
  const d = s.match(/(\d{1,2})\s*일/);
  return { year: y ? +y[1] : null, month: m ? +m[1] : null, day: d ? +d[1] : null };
}

// 드라이브 폴더 링크 또는 ID → ID (그 외 형식은 null)
function folderIdFrom(input) {
  const s = String(input || '').trim();
  const m = s.match(/folders\/([\w-]{10,})/) || s.match(/[?&]id=([\w-]{10,})/);
  if (m) return m[1];
  return /^[\w-]{10,}$/.test(s) ? s : null;
}

// "1.jpg" < "2.jpg" < "10.jpg" (숫자 우선, 그다음 이름)
function byNumberThenName(a, b) {
  const na = parseInt(String(a.name).match(/\d+/) || '', 10);
  const nb = parseInt(String(b.name).match(/\d+/) || '', 10);
  const ha = !Number.isNaN(na), hb = !Number.isNaN(nb);
  if (ha && hb && na !== nb) return na - nb;
  if (ha !== hb) return ha ? -1 : 1;
  return String(a.name).localeCompare(String(b.name));
}

const pad = (n) => String(n).padStart(2, '0');

/* 이미지가 있는 주 폴더 전체를 최신순으로. listChildren(folderId) → [{id,name,mimeType,modifiedTime,imageMediaMetadata}]
 * rootName: 루트 폴더 자신의 이름("2026년") — 루트가 연도 폴더일 때 연도를 여기서 읽는다.
 * (안 읽으면 해가 바뀐 뒤 2026년 폴더의 주보가 2027-MM-DD로 잘못 매겨짐) */
async function findAllBulletins({ listChildren, rootFolderId, rootName = '', fallbackYear, today = null }) {
  const out = [];
  // 이름 어디에도 연도가 없을 때: 올해로 보되, 그러면 2주 넘게 미래가 되는 날짜는 작년으로 본다
  // (1월에 연도 없는 "12월27일" 폴더가 올해 12월 = 최신으로 잡히는 것 방지)
  function dateOf(ctx) {
    const md = `${pad(ctx.month)}-${pad(ctx.day)}`;
    if (ctx.year) return `${ctx.year}-${md}`;
    let y = fallbackYear;
    if (today && `${y}-${md}` > addDays(today, 14)) y -= 1;
    return `${y}-${md}`;
  }
  async function descend(folder, ctx, depth) {
    const children = await listChildren(folder.id);
    if (ctx.month != null && ctx.day != null) {
      const images = children
        .filter((f) => String(f.mimeType || '').startsWith('image/'))
        .sort(byNumberThenName)
        .slice(0, MAX_IMAGES);
      if (images.length) {
        out.push({ folder, date: dateOf(ctx), images });
      }
      return;
    }
    if (depth >= MAX_DEPTH) return;
    const subs = children
      .filter((f) => f.mimeType === FOLDER_MIME)
      .map((f) => {
        const p = parseName(f.name);
        const next = {
          year: p.year ?? ctx.year,
          month: p.month ?? ctx.month,
          day: p.day ?? (p.month != null ? null : ctx.day),
        };
        return { f, p, next, key: (next.year || 0) * 10000 + (next.month || 0) * 100 + (next.day || 0) };
      })
      .filter((x) => x.p.year != null || x.p.month != null || x.p.day != null)
      .sort((a, b) => b.key - a.key);
    for (const s of subs) await descend(s.f, s.next, depth + 1);
  }
  const rp = parseName(rootName);
  await descend({ id: rootFolderId, name: rootName }, { year: rp.year, month: rp.month, day: rp.month != null ? rp.day : null }, 0);
  // 같은 날짜 폴더가 둘이면 먼저 찾은(이름순 최신) 것만
  const seen = new Set();
  return out
    .sort((a, b) => b.date.localeCompare(a.date))
    .filter((w) => (seen.has(w.date) ? false : (seen.add(w.date), true)));
}

// ── 날짜/요일 (주보 날짜 = 그 주 일요일. 금·토·일에만 메인에 표시) ──
// "YYYY-MM-DD" + n일 (시간대와 무관하게 날짜 문자열로만 계산)
function addDays(dateStr, n) {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
}
// 주보 표시 기간: 주보 날짜(일) 2일 전 금요일 ~ 당일 일요일 (index.html isShowing과 동일)
function isShowing(date, today) {
  return !!date && addDays(date, -2) <= today && today <= date;
}
// 뉴질랜드 현지 시각 → { today:"YYYY-MM-DD", weekday:0(일)~6(토), hour }
function nzNow(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Pacific/Auckland", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  }).formatToParts(now).map((x) => [x.type, x.value]));
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  return { today: `${p.year}-${p.month}-${p.day}`, weekday, hour: Number(p.hour), minute: Number(p.minute) };
}
// 금·토·일이면 이번 주 일요일 날짜, 그 외 요일은 null
function thisWeekSunday(nz) {
  const plus = { 5: 2, 6: 1, 0: 0 }[nz.weekday];
  return plus == null ? null : addDays(nz.today, plus);
}
/* 예약 실행 시 드라이브를 확인할지: 토 15시 이후 ~ 일요일. (주보는 보통 토요일 16~18시쯤 드라이브에 올라옴)
 * 이번 주 주보를 가져왔더라도 아래가 모두 맞을 때까지는 계속 확인한다:
 *  - 지난 주보 채우기 완료(complete)
 *  - 마지막으로 바뀐 뒤 STABLE_MS가 지남 — 이미지를 한 장씩 올리는 중에 가져가 일부만 보이는 것 방지
 *  - 이번 주 푸시 발송 완료(notifiedDate) — 푸시가 실패했으면 다음 실행에서 다시 시도
 * 다 끝난 뒤에도 일요일까지는 매시 정각(30분 간격 실행 중 절반)에 한 번씩 확인한다 — 토요일 저녁에
 * 오타를 고친 이미지로 바꿔 올려도 일요일 전에 반영되도록. (바뀐 게 없으면 목록 조회만 하고 끝남) */
const CHECK_FROM_WEEKDAY = 6; // 토
const CHECK_FROM_HOUR = 15;
const STABLE_MS = 55 * 60 * 1000; // 약 1시간 (30분 간격 예약 실행의 시각 오차를 감안해 5분 여유)
function shouldCheck(nz, latest, notifiedDate = null, nowMs = Date.now()) {
  if (nz.weekday !== CHECK_FROM_WEEKDAY && nz.weekday !== 0) return false;
  if (nz.weekday === CHECK_FROM_WEEKDAY && nz.hour < CHECK_FROM_HOUR) return false;
  const sunday = thisWeekSunday(nz);
  const done = latest && latest.date === sunday && latest.complete
    && notifiedDate === sunday
    && nowMs - (latest.syncedAt || 0) >= STABLE_MS;
  return !done || nz.minute < 15;
}

// 같은 파일 묶음인지 판별 (파일이 교체되면 modifiedTime이 바뀜)
function signatureOf(images) {
  return images.map((i) => `${i.id}:${i.modifiedTime || ''}`).join('|');
}

function extOf(mimeType) {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  return 'jpg';
}

/* 동기화 1회 실행.
 * deps: listChildren, downloadFile(id)→Buffer, uploadImage(path, buf, mime)→url,
 *       readHistory()→items[], writeHistory(items), readLatest()→bulletin|null, writeLatest(bulletin),
 *       deleteExcept(paths[]), rootFolderId, rootName (또는 roots:[{id,name}] 여러 루트), now(), maxCopies,
 *       shouldStop()→boolean — 시간 한도에 닿으면 남은 주는 다음 실행으로 미룸(pending),
 *       notify(latest)→boolean — 최신 주보가 표시 기간(금~일)이고 안정(STABLE_MS·complete)되면 매 실행 호출. 같은 날짜는 한 번만
 *         보내는 중복 방지와 "발송 성공 후 기록"은 notify 쪽 책임(실패하면 다음 실행에서 다시 시도됨)
 */
async function syncBulletins(deps) {
  const now = deps.now ? deps.now() : new Date();
  const maxCopies = deps.maxCopies || MAX_COPIES_PER_RUN;
  const keepWeeks = deps.keepWeeks || KEEP_WEEKS;
  const warn = (msg, e) => { try { if (deps.warn) deps.warn(msg, e); } catch (_) { /* noop */ } };
  const nz = nzNow(now);
  // 루트 여러 개(예: 2027년·2026년 폴더 — 해가 바뀌어도 지난 주보가 끊기지 않게)를 함께 훑는다
  const roots = (deps.roots && deps.roots.length)
    ? deps.roots
    : [{ id: deps.rootFolderId || DEFAULT_ROOT_FOLDER_ID, name: deps.rootName || '' }];
  const found = [];
  for (const r of roots) {
    found.push(...await findAllBulletins({
      listChildren: deps.listChildren,
      rootFolderId: r.id,
      rootName: r.name || '',
      fallbackYear: Number(nz.today.slice(0, 4)), // UTC가 아닌 뉴질랜드 연도
      today: nz.today,
    }));
  }
  const seen = new Set();
  // 다음 주 이후 날짜 폴더(미리 만들어 둔 다음 주 폴더, 이름 오타 등)는 아직 쓰지 않는다 — 그게 최신이 되면
  // 이번 주 주보가 표시 기간 중에 사라짐. 오늘+6일까지 = 이번(다가오는) 일요일까지만.
  const until = addDays(nz.today, 6);
  const weeks = found
    .filter((w) => w.date <= until)
    .sort((a, b) => b.date.localeCompare(a.date))
    .filter((w) => (seen.has(w.date) ? false : (seen.add(w.date), true)))
    .slice(0, keepWeeks); // 최근 한 달치만 보관 — 나머지는 아래 deleteExcept에서 Storage에서도 삭제
  // 드라이브에서 아무것도 못 찾으면(권한 문제 등) 기존 데이터를 지우지 않고 끝낸다
  if (!weeks.length) return { status: 'none' };

  const prevList = (await deps.readHistory()) || [];
  const prev = new Map(prevList.map((i) => [i.date, i]));

  async function copyWeek(w, signature, old) {
    // 같은 경로(같은 순번·같은 수정시각 = 같은 파일)는 다시 올리지 않고 기존 URL을 그대로 쓴다.
    // 다시 올리면 다운로드 토큰이 새로 발급돼, 이미 기기에 저장된·화면에 떠 있는 이전 URL이 깨진다.
    const oldUrl = new Map();
    if (old && Array.isArray(old.paths)) old.paths.forEach((p, i) => { if (old.images && old.images[i]) oldUrl.set(p, old.images[i].url); });
    const images = [];
    const paths = [];
    for (let i = 0; i < w.images.length; i += 1) {
      const f = w.images[i];
      const stamp = Date.parse(f.modifiedTime || '') || 0;
      const path = `bulletin/${w.date}/${i + 1}-${stamp}.${extOf(f.mimeType)}`;
      const url = oldUrl.get(path)
        || await deps.uploadImage(path, await deps.downloadFile(f.id), f.mimeType || 'image/jpeg');
      const meta = f.imageMediaMetadata || {};
      images.push({ url, name: f.name, width: meta.width || null, height: meta.height || null });
      paths.push(path);
    }
    return { date: w.date, title: w.folder.name, folderId: w.folder.id, images, paths, signature, syncedAt: now.getTime() };
  }

  const items = [];
  let copied = 0;
  let pending = 0;
  for (const w of weeks) {
    const signature = signatureOf(w.images);
    const old = prev.get(w.date);
    if (old && old.signature === signature) { items.push(old); continue; }
    // 복사 개수 한도나 시간 한도(deps.shouldStop — 호스팅 60초 제한 등)에 닿으면 다음 실행에서 이어서 복사.
    // 단, 한 번 실행에 최소 1주는 복사한다.
    if (copied >= maxCopies || (copied > 0 && deps.shouldStop && deps.shouldStop())) {
      pending += 1;
      if (old) items.push(old);
      continue;
    }
    items.push(await copyWeek(w, signature, old));
    copied += 1;
  }

  const changed = copied > 0 || items.length !== prevList.length
    || items.some((it, i) => !prevList[i] || prevList[i].date !== it.date || prevList[i].signature !== it.signature);
  if (changed) await deps.writeHistory(items);

  const { paths: _p, ...latest } = items[0];
  const cur = await deps.readLatest();
  const complete = pending === 0;
  if (!cur || cur.signature !== latest.signature || cur.historyCount !== items.length || cur.complete !== complete) {
    await deps.writeLatest({ ...latest, historyCount: items.length, complete });
  }
  // 푸시는 표시 기간(금~일)이면서, 지난 주보까지 다 채웠고(complete) 마지막으로 바뀐 뒤 STABLE_MS가 지났을 때만.
  // 이미지를 한 장씩 올리는 중에 "올라왔어요"를 보내 일부만 보이는 것을 막는다(최대 1시간 늦게 감).
  const stable = complete && now.getTime() - (latest.syncedAt || 0) >= STABLE_MS;
  let notified = false;
  if (deps.notify && stable && isShowing(latest.date, nz.today)) {
    // 푸시 실패해도 동기화는 성공 — 다음 실행에서 재시도. 원인은 로그로 남긴다
    try { notified = (await deps.notify(latest)) === true; } catch (e) { warn('주보 푸시 실패', e); }
  }

  // 목록에 남은 주보가 쓰는 파일만 남기고 정리 (실패해도 동기화 자체는 성공)
  if (changed) {
    const keep = items.flatMap((it) => it.paths || []);
    try { await deps.deleteExcept(keep); } catch (e) { warn('주보 이전 파일 정리 실패', e); }
  }
  return { status: changed ? "updated" : "unchanged", latest: items[0].date, total: items.length, copied, pending, notified };
}

module.exports = {
  DEFAULT_ROOT_FOLDER_ID, FOLDER_MIME, MAX_COPIES_PER_RUN, KEEP_WEEKS, STABLE_MS, parseName, folderIdFrom, byNumberThenName,
  findAllBulletins, signatureOf, syncBulletins, addDays, isShowing, nzNow, thisWeekSunday, shouldCheck,
};
