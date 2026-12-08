/* Cloud Function: 새 암송 구절 또는 새소식이 등록되면 웹 푸시 발송
 *
 * 트리거: /site/memoryVerse 문서가 수정될 때
 * 동작: verses 배열 또는 news 배열에 "새로운 id"가 추가되었으면, pushTokens에 저장된
 *       모든 기기로 데이터 메시지를 보냅니다. 각 기기의 서비스워커(sw.js)가
 *       알림을 띄우고 홈 아이콘 배지를 켭니다. 만료된 토큰은 자동 정리합니다.
 */
const { onDocumentUpdated, onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret, defineString } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const nodemailer = require('nodemailer');
const { BetaAnalyticsDataClient } = require('@google-analytics/data');

initializeApp();

/* ── GA4(Google Analytics) 조회 공통 헬퍼 ──
 * admin.html 통계 탭(gaStats)과 주간 통계 메일(weeklyStatsEmail)이 함께 사용.
 * 함수 런타임 서비스 계정(Cloud Console에서 확인 가능, 보통 {project-number}-compute@developer.gserviceaccount.com)에
 * GA4 속성 "뷰어" 권한을 미리 부여해야 합니다 — GA4 관리 > 속성 액세스 관리 > 사용자 추가 (1회, 수동).
 */
const GA4_PROPERTY_ID = '540435332'; // victorychurch-665a9 GA4 속성 ID
const PAGE_NAME_BY_PATH = { '/': '홈 (메인 화면)', '/prayer': '중보기도 게시판' };
const analyticsDataClient = new BetaAnalyticsDataClient();

// 화면 방문 수(pagePath 기준) + 버튼 클릭 수(menu_click 이벤트의 menu_name 파라미터) 동시 조회
async function fetchGaStats(startDate, endDate) {
  const [viewsResp] = await analyticsDataClient.runReport({
    property: `properties/${GA4_PROPERTY_ID}`,
    dateRanges: [{ startDate, endDate }],
    dimensions: [{ name: 'pagePath' }],
    metrics: [{ name: 'screenPageViews' }],
    limit: 20
  });
  const [clicksResp] = await analyticsDataClient.runReport({
    property: `properties/${GA4_PROPERTY_ID}`,
    dateRanges: [{ startDate, endDate }],
    dimensions: [{ name: 'customEvent:menu_name' }],
    metrics: [{ name: 'eventCount' }],
    dimensionFilter: {
      filter: { fieldName: 'eventName', stringFilter: { value: 'menu_click' } }
    },
    limit: 30
  });

  const views = {};
  (viewsResp.rows || []).forEach((r) => {
    const path = r.dimensionValues[0].value;
    const name = PAGE_NAME_BY_PATH[path];
    if (!name) return; // 관리자 화면 등 알 수 없는 경로는 방문자 통계에서 제외
    views[name] = (views[name] || 0) + Number(r.metricValues[0].value || 0);
  });

  const clicks = {};
  (clicksResp.rows || []).forEach((r) => {
    const name = r.dimensionValues[0].value;
    if (!name) return;
    clicks[name] = (clicks[name] || 0) + Number(r.metricValues[0].value || 0);
  });

  return { views, clicks };
}

// 구절을 고유 식별 (클라이언트 verseKeyOf와 동일한 규칙)
function keyOf(v) {
  if (!v) return '';
  if (v.id) return String(v.id);
  return (v.startDate || '') + '|' + ((v.text || '').trim());
}

// 새소식을 고유 식별 (id 기준)
function newsKeyOf(n) {
  if (!n) return '';
  if (n.id) return String(n.id);
  return (n.startDate || '') + '|' + (n.imageUrl || '');
}

/* 모든 등록 기기에 동일한 푸시를 보내고 만료 토큰을 정리합니다. */
async function pushToAll(db, body, url, tag) {
  const snap = await db.collection('pushTokens').get();
  const tokens = snap.docs.map((d) => d.get('token')).filter(Boolean);

  if (tokens.length === 0) {
    logger.info('등록된 토큰 없음 → 푸시 생략');
    return;
  }

  const messaging = getMessaging();
  const base = {
    data: { title: '빅토리처치', body, url: url || '/', ...(tag ? { tag } : {}) }, // tag: 알림 종류별 덮어쓰기 묶음(sw.js)
    webpush: { headers: { Urgency: 'high' }, fcmOptions: { link: url || '/' } }
  };

  const CHUNK = 500; // sendEachForMulticast 1회 최대 500개
  const invalidTokens = [];

  // 한 묶음이 실패해도 나머지 묶음은 계속 보낸다. 전부 실패했을 때만 예외 → 호출 쪽이 다음에 다시 시도.
  // (중간에 던지면 이미 받은 사람에게 재시도 때 또 가는 중복 발송이 생김)
  let sentChunks = 0;
  let lastError = null;
  for (let i = 0; i < tokens.length; i += CHUNK) {
    const chunk = tokens.slice(i, i + CHUNK);
    let res;
    try {
      res = await messaging.sendEachForMulticast({ ...base, tokens: chunk });
    } catch (e) {
      lastError = e;
      logger.error(`푸시 묶음 발송 실패 (${i}~${i + chunk.length - 1})`, e);
      continue;
    }
    sentChunks += 1;
    res.responses.forEach((r, idx) => {
      if (!r.success) {
        const code = (r.error && r.error.code) || '';
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token' ||
          code === 'messaging/invalid-argument'
        ) {
          invalidTokens.push(chunk[idx]);
        }
      }
    });
  }

  // 만료/무효 토큰 정리 (문서 ID = 토큰)
  await Promise.all(
    invalidTokens.map((t) => db.collection('pushTokens').doc(t).delete().catch(() => {}))
  );

  if (sentChunks === 0 && lastError) throw lastError;
  logger.info(`푸시 발송 완료. 대상=${tokens.length}, 무효정리=${invalidTokens.length}`);
}

exports.notifyNewVerse = onDocumentUpdated('site/memoryVerse', async (event) => {
  const before = (event.data && event.data.before && event.data.before.data()) || {};
  const after  = (event.data && event.data.after  && event.data.after.data())  || {};

  // 1) 새 암송 구절 감지
  const beforeKeys = new Set(
    (Array.isArray(before.verses) ? before.verses : []).map(keyOf)
  );
  const afterVerses = Array.isArray(after.verses) ? after.verses : [];
  // 지금 진행 중인 구절만 바로 알립니다. 미리 등록한(시작일이 미래인) 구절은 월요일 아침 verseStartPush가,
  // 이미 끝난 구절은 알리지 않습니다.
  const today = nzDayKey();
  const newVerses = afterVerses.filter((v) => v && (v.text || '').trim() && !beforeKeys.has(keyOf(v)))
    .filter((v) => isActiveOn(v, today));

  // 2) 새소식 감지
  const beforeNewsKeys = new Set(
    (Array.isArray(before.news) ? before.news : []).map(newsKeyOf)
  );
  const afterNews = Array.isArray(after.news) ? after.news : [];
  const newNews = afterNews.filter((n) => n && n.imageUrl && !beforeNewsKeys.has(newsKeyOf(n)));

  if (newVerses.length === 0 && newNews.length === 0) {
    logger.info('새로 추가된 구절/새소식 없음 → 푸시 생략');
    return;
  }

  const db = getFirestore();

  // 새 구절 푸시
  if (newVerses.length > 0) await pushVerses(db, newVerses);

  // 새소식 푸시
  if (newNews.length > 0) {
    await pushToAll(db, '교회에 새소식이 올라왔어요.', '/');
  }
});

/* 오늘(뉴질랜드 날짜) 표시 기간 안에 있는 구절인지 — 메인 화면 classify()와 같은 기준 */
function isActiveOn(v, day) {
  return (!v.startDate || v.startDate <= day) && (!v.endDate || day <= v.endDate);
}
/* 기간이 겹치면 나중에 올린(createdAt 최신) 구절이 메인에 표시됩니다(index.html classify()와 동일). */
function newestFirst(a, b) {
  return ((b.createdAt || 0) - (a.createdAt || 0)) || String(b.startDate || '').localeCompare(String(a.startDate || ''));
}

/* 구절 알림은 구절마다 한 번만 보냅니다. 보낸 id는 systemConfig/verseNotify.ids에 기록해
 * 등록 즉시 알림(notifyNewVerse)과 시작일 알림(verseStartPush)이 겹치지 않게 합니다. */
const VERSE_NOTIFY_DOC = 'systemConfig/verseNotify';
async function pushVerses(db, verses) {
  const stateRef = db.doc(VERSE_NOTIFY_DOC);
  const sent = new Set(((await stateRef.get()).get('ids')) || []);
  const pending = verses.filter((v) => !sent.has(keyOf(v)));
  if (pending.length === 0) {
    logger.info('이미 알린 구절 → 푸시 생략');
    return;
  }
  const latest = pending.slice().sort(newestFirst)[0];
  const ref = (latest.reference || '').trim();
  const body = ref ? `${ref} — 이번 주 암송 구절이 올라왔어요.` : '이번 주 암송 구절이 올라왔어요.';
  await pushToAll(db, body, '/');
  await stateRef.set({ ids: FieldValue.arrayUnion(...pending.map(keyOf)) }, { merge: true });
}

/* 주간 구절 알림: 매주 월요일 07:00(뉴질랜드 시간)에 이번 주 메인에 표시되는 구절을 알립니다.
 * 대량 등록으로 미리 올려 둔 구절이 그 주 월요일에 맞춰 알림됩니다. 이미 알린 구절이면 보내지 않습니다. */
exports.verseStartPush = onSchedule(
  { schedule: 'every monday 07:00', timeZone: 'Pacific/Auckland', region: 'us-central1' },
  async () => {
    const db = getFirestore();
    const snap = await db.doc('site/memoryVerse').get();
    const verses = (snap.exists && Array.isArray(snap.get('verses'))) ? snap.get('verses') : [];
    const today = nzDayKey();
    const shown = verses.filter((v) => v && (v.text || '').trim() && isActiveOn(v, today)).sort(newestFirst)[0];
    if (!shown) {
      logger.info('이번 주 표시되는 구절 없음 → 푸시 생략');
      return;
    }
    await pushVerses(db, [shown]);
  }
);

/* 알림 구독 기기 수 집계 (admin 화면에서 호출)
 * pushTokens는 보안 규칙상 클라이언트가 목록 조회 불가 → Admin SDK로 집계해 숫자만 반환.
 * 호스팅 rewrite를 통해 /api/push-count 로 같은 출처에서 호출됩니다.
 */
exports.pushTokenCount = onRequest({ cors: true, region: 'us-central1' }, async (req, res) => {
  try {
    const db = getFirestore();
    const snap = await db.collection('pushTokens').get();
    let ios = 0;
    let android = 0;
    let other = 0;
    snap.forEach((d) => {
      const p = (d.get('platform') || 'other');
      if (p === 'ios') ios += 1;
      else if (p === 'android') android += 1;
      else other += 1;
    });
    res.set('Cache-Control', 'no-store');
    res.json({ count: snap.size, ios, android, other });
  } catch (e) {
    logger.error('pushTokenCount 실패', e);
    res.status(500).json({ error: 'failed' });
  }
});

/* GA4 방문·클릭 통계 조회 (admin.html 통계 탭에서 호출)
 * 쿼리: ?range=today|7|30|all  또는  ?from=YYYY-MM-DD&to=YYYY-MM-DD
 * 호스팅 rewrite를 통해 /api/ga-stats 로 같은 출처에서 호출됩니다.
 */
exports.gaStats = onRequest({ cors: true, region: 'us-central1' }, async (req, res) => {
  try {
    const range = String(req.query.range || '');
    let startDate, endDate;
    if (req.query.from || req.query.to) {
      startDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : '2020-01-01';
      endDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : 'today';
    } else if (range === 'today') {
      startDate = 'today'; endDate = 'today';
    } else if (range === '30') {
      startDate = '29daysAgo'; endDate = 'today';
    } else if (range === 'all') {
      startDate = '2020-01-01'; endDate = 'today';
    } else {
      startDate = '6daysAgo'; endDate = 'today'; // 기본: 최근 7일
    }

    const { views, clicks } = await fetchGaStats(startDate, endDate);
    res.set('Cache-Control', 'no-store');
    res.json({ from: startDate, to: endDate, views, clicks });
  } catch (e) {
    logger.error('gaStats 실패', e);
    res.status(500).json({ error: 'failed', message: e.message || String(e) });
  }
});

/* Google Cloud TTS: 저장된 구절만 남성 음성으로 생성하고 비공개 Storage 경로에 캐시합니다.
 * 인증은 함수 런타임 서비스 계정(ADC)을 사용하므로 별도 API 키가 없습니다. */
const { getStorage } = require('firebase-admin/storage');
const { getApp } = require('firebase-admin/app');
const { createTtsHandler } = require('./tts');
// ElevenLabs(1순위): functions/.env 의 ELEVENLABS_API_KEY / ELEVENLABS_VOICE_ID (git 제외 파일, 배포 시 함께 올라감).
// 둘 중 하나라도 비면 Google TTS만 씁니다.
const ELEVENLABS_API_KEY = defineString('ELEVENLABS_API_KEY', { default: '' });
const ELEVENLABS_VOICE_ID = defineString('ELEVENLABS_VOICE_ID', { default: '' });
exports.ttsProxy = onRequest({
  region: 'us-central1', timeoutSeconds: 60, memory: '512MiB',
  maxInstances: 2, concurrency: 4,
}, createTtsHandler({
  getElevenConfig: async () => ({ apiKey: ELEVENLABS_API_KEY.value(), voiceId: ELEVENLABS_VOICE_ID.value() }),
  readDocument: async () => {
    const snap = await getFirestore().doc('site/memoryVerse').get();
    return snap.exists ? snap.data() : {};
  },
  readCache: async key => {
    try {
      const [audio] = await getStorage().bucket().file(`tts-cache/${key}.wav`).download();
      return audio;
    } catch (err) { if (Number(err.code) === 404) return null; throw err; }
  },
  writeCache: (key, audio) => getStorage().bucket().file(`tts-cache/${key}.wav`).save(audio, {
    resumable: false, metadata: { contentType: 'audio/wav', cacheControl: 'private, max-age=31536000' },
  }),
  getAccessToken: async () => (await getApp().options.credential.getAccessToken()).access_token,
  log: (message, detail) => logger.warn(message, detail),
}));

/* 중보기도 등록 시 이메일 알림 발송 */
exports.sendPrayerEmail = onDocumentCreated('prayers/{id}', async (event) => {
  const snap = event.data;
  if (!snap) {
    logger.info('데이터 스냅샷 없음');
    return;
  }
  const data = snap.data();
  const id = event.params.id;

  logger.info(`새 중보기도 요청 감지: ${id}`, data);

  const db = getFirestore();
  
  // 1. Firestore에서 SMTP 설정 조회 (보안 상 클라이언트 조회 차단된 systemConfig/email)
  let smtpConfig;
  try {
    const configSnap = await db.collection('systemConfig').doc('email').get();
    if (configSnap.exists) {
      smtpConfig = configSnap.data();
    }
  } catch (err) {
    logger.error('systemConfig/email 조회 실패', err);
  }

  if (!smtpConfig || !smtpConfig.user || !smtpConfig.pass) {
    logger.warn('SMTP 설정이 Firestore(systemConfig/email)에 존재하지 않거나 불완전하여 이메일을 발송할 수 없습니다.');
    return;
  }

  // 2. 비공개 기도제목인 경우, prayerContents/{id} 에서 실제 기도내용 조회
  let content = data.content || '';
  if (data.visibility === 'private') {
    try {
      const contentSnap = await db.collection('prayerContents').doc(id).get();
      if (contentSnap.exists) {
        content = contentSnap.data().text || '';
      }
    } catch (err) {
      logger.error(`비공개 기도내용 조회 실패 (ID: ${id})`, err);
    }
  }

  // 3. SMTP 트랜스포터 설정
  const transporter = nodemailer.createTransport({
    host: smtpConfig.host || 'smtp.naver.com',
    port: smtpConfig.port || 465,
    secure: smtpConfig.secure !== false, // 기본값: true (SSL)
    auth: {
      user: smtpConfig.user,
      pass: smtpConfig.pass
    }
  });

  const name = data.name || '익명';
  const title = data.title || '(제목 없음)';
  const visibilityText = data.visibility === 'private' ? '비공개' : '공개';
  
  // 뉴질랜드 시간대 기준으로 일시 문자열 생성
  const createdAtStr = data.createdAt 
    ? new Date(data.createdAt.toDate()).toLocaleString('ko-KR', { timeZone: 'Pacific/Auckland' }) 
    : new Date().toLocaleString('ko-KR', { timeZone: 'Pacific/Auckland' });

  // 4. 이메일 본문 작성
  const mailSubject = `[중보기도 요청] ${name} 성도님의 기도제목이 등록되었습니다.`;
  const mailText = `
[새 중보기도 등록 안내]

- 작성자: ${name}
- 등록 일시: ${createdAtStr} (뉴질랜드 시간)
- 공개 여부: ${visibilityText}
- 기도 제목: ${title}

[기도 내용]
${content || '(내용이 없습니다)'}
  `;

  const mailHtml = `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e9eaee; border-radius: 12px; background-color: #ffffff;">
      <h2 style="color: #16265c; border-bottom: 2px solid #21428d; padding-bottom: 10px; margin-top: 0;">🙏 새 중보기도 등록 안내</h2>
      <p style="font-size: 15px; color: #333333; line-height: 1.6;">새로운 중보기도 제목이 등록되었습니다. 함께 기도해주세요.</p>
      
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 14px;">
        <tr style="border-bottom: 1px solid #e9eaee;">
          <th style="text-align: left; padding: 10px 0; width: 120px; color: #666666;">작성자</th>
          <td style="padding: 10px 0; font-weight: bold; color: #1e293b;">${name}</td>
        </tr>
        <tr style="border-bottom: 1px solid #e9eaee;">
          <th style="text-align: left; padding: 10px 0; color: #666666;">등록 일시</th>
          <td style="padding: 10px 0; color: #1e293b;">${createdAtStr}</td>
        </tr>
        <tr style="border-bottom: 1px solid #e9eaee;">
          <th style="text-align: left; padding: 10px 0; color: #666666;">공개 여부</th>
          <td style="padding: 10px 0; color: #1e293b;">
            <span style="display: inline-block; padding: 3px 8px; border-radius: 6px; font-size: 12px; font-weight: bold; ${data.visibility === 'private' ? 'background-color: #fee2e2; color: #991b1b;' : 'background-color: #dcfce7; color: #166534;'}">
              ${visibilityText}
            </span>
          </td>
        </tr>
        <tr style="border-bottom: 1px solid #e9eaee;">
          <th style="text-align: left; padding: 10px 0; color: #666666;">기도 제목</th>
          <td style="padding: 10px 0; font-weight: bold; color: #16265c; font-size: 15px;">${title}</td>
        </tr>
      </table>
      
      <div style="background-color: #f8fafc; border-left: 4px solid #21428d; padding: 15px; border-radius: 4px; margin-top: 20px;">
        <h4 style="margin-top: 0; margin-bottom: 10px; color: #475569;">기도 내용</h4>
        <p style="margin: 0; font-size: 14.5px; line-height: 1.6; color: #1e293b; white-space: pre-wrap;">${content || '(내용이 없습니다)'}</p>
      </div>
      
      <div style="margin-top: 30px; text-align: center; font-size: 12px; color: #9ca3af; border-top: 1px solid #e9eaee; padding-top: 15px;">
        본 메일은 빅토리처치 중보기도 시스템에서 자동으로 발송되었습니다.
      </div>
    </div>
  `;

  // 수신자 지정 (기본값 설정 및 Firestore 설정 덮어쓰기 지원)
  const defaultTo = 'nzvictorychurch@hotmail.com, gt1984@naver.com';
  const finalTo = smtpConfig.to ? smtpConfig.to : defaultTo;

  try {
    const info = await transporter.sendMail({
      from: `"${smtpConfig.senderName || '빅토리처치 중보기도'}" <${smtpConfig.user}>`,
      to: finalTo,
      subject: mailSubject,
      text: mailText,
      html: mailHtml
    });
    logger.info(`이메일 발송 성공: ${info.messageId} -> 수신자: ${finalTo}`);
  } catch (err) {
    logger.error('이메일 SMTP 발송 오류', err);
  }
});

/* ── 주간 방문·클릭 통계 이메일 ──
 * 매주 토요일 18:00 (뉴질랜드 시간), GA4(fetchGaStats)에서 최근 7일 / 이전 7일 데이터를
 * 각각 조회해 비교 리포트를 메일로 보냅니다. SMTP 설정은 sendPrayerEmail과 동일하게
 * Firestore systemConfig/email 문서를 사용하며, 수신자는 statsTo 필드로 덮어쓸 수 있습니다.
 */

// 뉴질랜드 시간대 기준 YYYY-MM-DD (offsetDays일 전/후) — GA4 dateRanges에 절대 날짜로 사용
function nzDayKey(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'Pacific/Auckland' });
}

// 지난주 대비 증감 뱃지
function deltaBadge(cur, prev) {
  const diff = cur - prev;
  if (diff > 0) return `<span style="color:#166534; font-size:12px;">▲ +${diff.toLocaleString()}</span>`;
  if (diff < 0) return `<span style="color:#991b1b; font-size:12px;">▼ ${diff.toLocaleString()}</span>`;
  return '<span style="color:#9ca3af; font-size:12px;">—</span>';
}

// {이름: 수} 맵을 내림차순 정렬된 HTML 표 행으로 (이름은 GA4가 반환한 값을 그대로 사용)
function statsTableRows(curMap, prevMap) {
  const rows = Object.entries(curMap)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);
  if (rows.length === 0) {
    return '<tr><td colspan="3" style="padding:10px 0; color:#9ca3af;">기록이 없습니다.</td></tr>';
  }
  return rows.map((r, i) => `
    <tr style="border-bottom:1px solid #e9eaee;">
      <td style="padding:8px 0; color:#1e293b;">${i + 1}. ${r.name}</td>
      <td style="padding:8px 0; text-align:right; font-weight:bold; color:#16265c;">${r.count.toLocaleString()}회</td>
      <td style="padding:8px 0 8px 12px; text-align:right; width:70px;">${deltaBadge(r.count, prevMap[r.name] || 0)}</td>
    </tr>`).join('');
}

exports.weeklyStatsEmail = onSchedule(
  { schedule: 'every saturday 18:00', timeZone: 'Pacific/Auckland', region: 'us-central1' },
  async () => {
    const db = getFirestore();

    // SMTP 설정 (sendPrayerEmail과 공유)
    let smtpConfig;
    try {
      const configSnap = await db.collection('systemConfig').doc('email').get();
      if (configSnap.exists) smtpConfig = configSnap.data();
    } catch (err) {
      logger.error('systemConfig/email 조회 실패', err);
    }
    if (!smtpConfig || !smtpConfig.user || !smtpConfig.pass) {
      logger.warn('SMTP 설정 없음 → 주간 통계 메일 발송 불가');
      return;
    }

    const to = nzDayKey(0);        // 오늘(토요일)
    const from = nzDayKey(-6);     // 6일 전 → 최근 7일
    const prevTo = nzDayKey(-7);
    const prevFrom = nzDayKey(-13);
    const [cur, prev] = await Promise.all([
      fetchGaStats(from, to),
      fetchGaStats(prevFrom, prevTo)
    ]);

    const totalViews = Object.values(cur.views).reduce((s, v) => s + v, 0);
    const totalClicks = Object.values(cur.clicks).reduce((s, v) => s + v, 0);
    const prevViews = Object.values(prev.views).reduce((s, v) => s + v, 0);
    const prevClicks = Object.values(prev.clicks).reduce((s, v) => s + v, 0);

    const mailSubject = `[빅토리처치 주간 통계] ${from} ~ ${to} 방문 ${totalViews.toLocaleString()}회 · 클릭 ${totalClicks.toLocaleString()}회`;
    const mailHtml = `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e9eaee; border-radius: 12px; background-color: #ffffff;">
      <h2 style="color: #16265c; border-bottom: 2px solid #21428d; padding-bottom: 10px; margin-top: 0;">📊 주간 방문·클릭 통계</h2>
      <p style="font-size: 14px; color: #666666; margin: 6px 0 18px;">기간: <b>${from} ~ ${to}</b> (뉴질랜드 시간, 최근 7일) · 증감은 이전 7일 대비</p>

      <table style="width:100%; border-collapse:collapse; margin:0 0 20px; font-size:14px;">
        <tr>
          <td style="padding:14px; background:#f8fafc; border-radius:8px; text-align:center;">
            <div style="font-size:12px; color:#666666;">화면 방문</div>
            <div style="font-size:22px; font-weight:bold; color:#16265c;">${totalViews.toLocaleString()}회</div>
            ${deltaBadge(totalViews, prevViews)}
          </td>
          <td style="width:12px;"></td>
          <td style="padding:14px; background:#f8fafc; border-radius:8px; text-align:center;">
            <div style="font-size:12px; color:#666666;">버튼 클릭</div>
            <div style="font-size:22px; font-weight:bold; color:#16265c;">${totalClicks.toLocaleString()}회</div>
            ${deltaBadge(totalClicks, prevClicks)}
          </td>
        </tr>
      </table>

      <h3 style="color:#475569; font-size:15px; margin:20px 0 6px;">📱 화면 방문 수</h3>
      <table style="width:100%; border-collapse:collapse; font-size:14px;">
        ${statsTableRows(cur.views, prev.views)}
      </table>

      <h3 style="color:#475569; font-size:15px; margin:22px 0 6px;">👆 버튼 클릭 수 (많이 누른 순)</h3>
      <table style="width:100%; border-collapse:collapse; font-size:14px;">
        ${statsTableRows(cur.clicks, prev.clicks)}
      </table>

      <div style="margin-top:26px; text-align:center;">
        <a href="https://analytics.google.com/analytics/web/#/p540435332/reports/intelligenthome"
           style="display:inline-block; padding:10px 18px; background:#21428d; color:#ffffff; text-decoration:none; border-radius:8px; font-size:14px; margin:0 4px;">Google Analytics 열기</a>
        <a href="https://victorychurch-665a9.web.app/admin"
           style="display:inline-block; padding:10px 18px; background:#f8fafc; color:#16265c; text-decoration:none; border-radius:8px; font-size:14px; border:1px solid #e9eaee; margin:0 4px;">관리자 통계 탭</a>
      </div>

      <div style="margin-top: 26px; text-align: center; font-size: 12px; color: #9ca3af; border-top: 1px solid #e9eaee; padding-top: 15px;">
        본 메일은 매주 토요일 오후 6시(뉴질랜드 시간)에 자동 발송됩니다.<br>
        방문자 수(고유 사용자)·유입 경로 등 자세한 지표는 Google Analytics에서 확인하세요.
      </div>
    </div>`;

    const finalTo = smtpConfig.statsTo || 'gt1984korea@gmail.com';
    const transporter = nodemailer.createTransport({
      host: smtpConfig.host || 'smtp.naver.com',
      port: smtpConfig.port || 465,
      secure: smtpConfig.secure !== false,
      auth: { user: smtpConfig.user, pass: smtpConfig.pass }
    });

    try {
      const info = await transporter.sendMail({
        from: `"${smtpConfig.senderName || '빅토리처치 통계'}" <${smtpConfig.user}>`,
        to: finalTo,
        subject: mailSubject,
        html: mailHtml
      });
      logger.info(`주간 통계 메일 발송 성공: ${info.messageId} -> ${finalTo}`);
    } catch (err) {
      logger.error('주간 통계 메일 발송 오류', err);
    }
  }
);

/* ── 주보 자동 동기화 (구글 드라이브 → Storage → Firestore) ──
 * 로직은 ./bulletin.js. 토요일 15시~일요일 30분마다 드라이브의 주 폴더(예: 2026년/12월/12월06일)들을 확인해, 새로 생기거나
 * 바뀐 주의 이미지만 Storage `bulletin/`로 복사합니다. 전체 목록은 site/bulletins.items(지난 주보 화면용),
 * 최신 1개는 site/memoryVerse.bulletin(메인 화면 실시간 구독용)에 기록합니다.
 * 사전 설정(1회, BULLETIN_SETUP.md): Drive API 사용 설정 + 드라이브 폴더를 함수 서비스 계정에 "뷰어"로 공유.
 * 해 바뀜: 루트(2026년)의 상위 폴더도 공유돼 있으면 최신 연도 폴더 2개를 자동으로 훑습니다. 아니면
 * systemConfig/bulletin.rootFolderId 에 새 연도 폴더 링크/ID를 넣습니다. */
const { randomUUID } = require('crypto');
const bulletin = require('./bulletin');
const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';

// 함수 런타임 서비스 계정의 Drive 읽기 전용 토큰 (기본 ADC 토큰은 Drive 범위가 없어 메타데이터 서버에 범위를 지정해 요청)
async function driveToken() {
  const r = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token'
      + '?scopes=https://www.googleapis.com/auth/drive.readonly',
    { headers: { 'Metadata-Flavor': 'Google' } });
  if (!r.ok) throw new Error(`Drive 토큰 발급 실패 (${r.status})`);
  return (await r.json()).access_token;
}

/* 새 주보 푸시 (구절 푸시와 같은 pushToAll). 같은 날짜 주보는 한 번만 — systemConfig/bulletinNotify.date로
 * 예약 실행과 수동 실행이 겹쳐도 중복 발송하지 않습니다. 알림을 누르면 /?bulletin=1 → 주보 보기 화면이 바로 열림. */
const BULLETIN_NOTIFY_DOC = 'systemConfig/bulletinNotify';
// 발송에 성공한 뒤에만 날짜를 기록 → 실패하면 다음 실행에서 다시 시도. (동시 실행은 아래 잠금이 막음)
async function notifyBulletin(latest) {
  const db = getFirestore();
  const ref = db.doc(BULLETIN_NOTIFY_DOC);
  if ((await ref.get()).get('date') === latest.date) return false;
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(latest.date || '');
  const label = m ? `${Number(m[1])}월 ${Number(m[2])}일 ` : '이번 주 ';
  await pushToAll(db, `${label}주보가 올라왔어요. 눌러서 보세요.`, '/?bulletin=1', 'bulletin');
  await ref.set({ date: latest.date, at: FieldValue.serverTimestamp() });
  return true;
}

/* 동기화는 한 번에 하나만 (예약 실행과 /api/bulletin-sync가 겹치면 같은 경로에 서로 다른 다운로드 토큰을
 * 덮어써 깨진 이미지 URL이 저장될 수 있음). 함수가 비정상 종료해도 LOCK_MS 뒤엔 풀림. */
const BULLETIN_LOCK_DOC = 'systemConfig/bulletinSyncLock';
const BULLETIN_LOCK_MS = 6 * 60 * 1000; // 함수 timeoutSeconds(300)보다 길게
async function withBulletinLock(fn) {
  const db = getFirestore();
  const ref = db.doc(BULLETIN_LOCK_DOC);
  const id = randomUUID();
  const got = await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (s.exists && (s.get('until') || 0) > Date.now()) return false;
    tx.set(ref, { id, until: Date.now() + BULLETIN_LOCK_MS });
    return true;
  });
  if (!got) return { status: 'busy' };
  try {
    return await fn();
  } finally {
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (s.exists && s.get('id') === id) tx.delete(ref);
    }).catch(() => {});
  }
}

// timeBudgetMs: 이 시간이 지나면 남은 주는 복사하지 않고 다음 실행으로 미룸(응답의 pending)
async function runBulletinSync({ maxCopies, timeBudgetMs } = {}) {
  return withBulletinLock(() => runBulletinSyncUnlocked({ maxCopies, timeBudgetMs }));
}

const YEAR_FOLDER_RE = /^\s*(\d{4})\s*년\s*$/;

async function runBulletinSyncUnlocked({ maxCopies, timeBudgetMs = 240 * 1000 } = {}) {
  const startedAt = Date.now();
  const db = getFirestore();
  const bucket = getStorage().bucket();
  const token = await driveToken();
  const auth = { Authorization: `Bearer ${token}` };

  // 폴더의 자식 전체 (200개 넘으면 nextPageToken으로 이어서)
  async function listChildren(folderId) {
    if (!/^[\w-]+$/.test(folderId)) throw new Error('잘못된 폴더 ID');
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const fields = encodeURIComponent('nextPageToken,files(id,name,mimeType,modifiedTime,imageMediaMetadata(width,height))');
    const out = [];
    let pageToken = '';
    for (let page = 0; page < 20; page += 1) {
      const r = await fetch(`${DRIVE_FILES}?q=${q}&fields=${fields}&pageSize=200`
        + '&supportsAllDrives=true&includeItemsFromAllDrives=true'
        + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''), { headers: auth });
      if (!r.ok) throw new Error(`드라이브 목록 조회 실패 (${r.status}) ${await r.text()}`);
      const j = await r.json();
      out.push(...(j.files || []));
      pageToken = j.nextPageToken || '';
      if (!pageToken) break;
    }
    return out;
  }

  const cfg = (await db.doc('systemConfig/bulletin').get()).data() || {};
  const rootFolderId = bulletin.folderIdFrom(cfg.rootFolderId) || bulletin.DEFAULT_ROOT_FOLDER_ID;
  // 루트 폴더 이름("2026년")에서 연도를 읽고, 상위 폴더도 확인하기 위해 이름·부모 조회
  const rootRes = await fetch(`${DRIVE_FILES}/${encodeURIComponent(rootFolderId)}?fields=name,parents&supportsAllDrives=true`, { headers: auth });
  if (!rootRes.ok) throw new Error(`드라이브 루트 폴더 조회 실패 (${rootRes.status}) ${await rootRes.text()}`);
  const rootMeta = await rootRes.json();
  const rootName = rootMeta.name || '';

  /* 해 바뀜 자동 대응: 루트가 연도 폴더("2026년")이고 그 상위 폴더도 서비스 계정에 공유되어 있으면,
   * 상위 폴더의 연도 폴더 중 최신 2개(예: 2027년·2026년)를 함께 훑는다 → 1월에 새 연도 폴더가 생겨도
   * 설정을 바꾸지 않아도 되고, 지난 주보(작년 12월)도 이어진다. 상위 폴더를 못 읽으면 루트만 쓴다. */
  let roots = [{ id: rootFolderId, name: rootName }];
  const rootYear = YEAR_FOLDER_RE.exec(rootName);
  const parentId = Array.isArray(rootMeta.parents) ? rootMeta.parents[0] : null;
  if (rootYear && parentId) {
    try {
      const years = (await listChildren(parentId))
        .filter((f) => f.mimeType === bulletin.FOLDER_MIME && YEAR_FOLDER_RE.test(f.name || ''))
        .map((f) => ({ id: f.id, name: f.name, y: Number(YEAR_FOLDER_RE.exec(f.name)[1]) }))
        .filter((f) => f.y >= Number(rootYear[1]))
        .sort((a, b) => b.y - a.y);
      if (years.length) {
        roots = years.filter((f) => f.y >= years[0].y - 1).slice(0, 2).map(({ id, name }) => ({ id, name }));
      }
    } catch (e) {
      logger.info('주보: 상위 폴더를 읽을 수 없어 루트 폴더만 확인합니다', { parentId, message: e.message });
    }
  }

  const r = await bulletin.syncBulletins({
    roots,
    maxCopies,
    shouldStop: () => Date.now() - startedAt > timeBudgetMs,
    warn: (msg, e) => logger.warn(msg, { message: (e && e.message) || String(e) }),
    notify: notifyBulletin,
    listChildren,
    downloadFile: async (id) => {
      const r = await fetch(`${DRIVE_FILES}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, { headers: auth });
      if (!r.ok) throw new Error(`드라이브 파일 다운로드 실패 (${r.status})`);
      return Buffer.from(await r.arrayBuffer());
    },
    // 다운로드 토큰 URL로 공개 → storage.rules 수정 없이 브라우저에서 표시 가능 (새소식 이미지와 같은 방식)
    uploadImage: async (path, buf, contentType) => {
      const dl = randomUUID();
      await bucket.file(path).save(buf, {
        resumable: false,
        metadata: { contentType, cacheControl: 'public, max-age=31536000', metadata: { firebaseStorageDownloadTokens: dl } },
      });
      return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${dl}`;
    },
    readHistory: async () => (await db.doc('site/bulletins').get()).get('items') || [],
    writeHistory: (items) => db.doc('site/bulletins').set({ items, updatedAt: FieldValue.serverTimestamp() }),
    readLatest: async () => (await db.doc('site/memoryVerse').get()).get('bulletin') || null,
    writeLatest: (b) => db.doc('site/memoryVerse').set({ bulletin: b }, { merge: true }),
    deleteExcept: async (keep) => {
      const [files] = await bucket.getFiles({ prefix: 'bulletin/' });
      await Promise.all(files.filter((f) => !keep.includes(f.name)).map((f) => f.delete().catch(() => {})));
    },
  });
  // 최신 주보가 3주 넘게 오래됐으면 경고 로그 (새 연도 폴더를 못 보는 등 — BULLETIN_SETUP.md "해가 바뀔 때")
  const today = bulletin.nzNow().today;
  if (r.latest && r.latest < bulletin.addDays(today, -21)) {
    logger.warn('주보: 최신 주보가 3주 넘게 오래됐습니다. 새 연도 폴더가 공유되어 있는지 확인하세요.',
      { latest: r.latest, roots: roots.map((x) => x.name) });
  }
  return { ...r, roots: roots.map((x) => x.name) };
}

/* 토·일 30분마다 실행(뉴질랜드 시간). 주보는 보통 토요일 16~18시쯤 드라이브에 올라오므로 토요일은 15시부터
 * 확인하고, 이번 주(그 주 일요일 날짜) 주보를 가져온 뒤에는 드라이브를 더 확인하지 않습니다(bulletin.shouldCheck). */
exports.bulletinSync = onSchedule(
  { schedule: '*/30 * * * 6,0', timeZone: 'Pacific/Auckland', region: 'us-central1', timeoutSeconds: 300, memory: '512MiB' },
  async () => {
    const db = getFirestore();
    const latest = (await db.doc('site/memoryVerse').get()).get('bulletin') || null;
    const notifiedDate = (await db.doc(BULLETIN_NOTIFY_DOC).get()).get('date') || null;
    if (!bulletin.shouldCheck(bulletin.nzNow(), latest, notifiedDate)) return;
    const r = await runBulletinSync();
    logger.info('주보 동기화', r);
  }
);

/* 즉시 동기화 (배포 직후 1회 + 확인용). 호스팅 rewrite: /api/bulletin-sync?key=...
 * 요일과 상관없이 실행하고, 최근 주보를 한 번에 채웁니다. 드라이브 조회·Storage/Firestore 쓰기·푸시까지
 * 일으키므로 functions/.env 의 BULLETIN_SYNC_KEY 와 같은 key가 있어야 실행됩니다(비어 있으면 사용 안 함). */
const BULLETIN_SYNC_KEY = defineString('BULLETIN_SYNC_KEY', { default: '' });
function sameSecret(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && require('crypto').timingSafeEqual(x, y);
}
exports.bulletinSyncNow = onRequest(
  { region: 'us-central1', maxInstances: 1, timeoutSeconds: 300, memory: '512MiB' },
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const key = BULLETIN_SYNC_KEY.value();
    if (!key) return res.status(403).json({ error: 'disabled', message: 'functions/.env 에 BULLETIN_SYNC_KEY를 설정하세요.' });
    if (!sameSecret(req.query.key || req.get('x-sync-key'), key)) return res.status(403).json({ error: 'forbidden' });
    try {
      // 호스팅 rewrite는 60초에 응답을 끊으므로 45초 안에 끝내고, 남은 주는 응답의 pending > 0 → 다시 열면 이어서 복사
      const r = await runBulletinSync({ maxCopies: 60, timeBudgetMs: 45 * 1000 });
      res.json(r);
    } catch (e) {
      logger.error('bulletinSyncNow 실패', e);
      res.status(500).json({ error: 'failed', message: e.message || String(e) });
    }
  }
);
