import { NextResponse } from "next/server";
import OpenAI from "openai";
import { buildEventExtractionPrompt, captionLacksDay, dateContradictsWeekday, sanitizeParsedEvent, type ParsedEventInfo } from "@/lib/ai-event-prompt";
import {
  type ConcertRecord,
  hasMinimumEventInfo,
  isSameConcert,
  mergeConcerts,
  normalizeDateString,
  normalizeVenueKey,
  extractDateRange,
  getDateRange,
  looksLikeFestival,
} from "@/lib/event-merge";
import { isNonOfficialFestivalPost, isPrequelTitle } from "@/lib/official-festivals";
import { extractScheduleFromPoster } from "@/lib/poster-vision";
import { canonicalVenueName, venueForAccount } from "@/lib/venues";
import { persistPosterImage, getLastPersistError } from "@/lib/poster";
import { fetchLatestPostsViaGraph } from "@/lib/instagram-graph";
import { isKoreanEvent } from "@/lib/events";
import { sendAdminAlert, notifyPendingArtistRequests } from "@/lib/notify-admin";
import { notifyNewEventFromRecord, notifyMergedEventNewArtists } from "@/lib/push-new-event";

// 빌드 타임에 정적 처리 금지 — 항상 런타임에서만 실행
export const dynamic = "force-dynamic";
// 계정 수가 늘어도 타임아웃 나지 않도록 (Fluid Compute)
export const maxDuration = 300;

// 빈 포스터(또는 인스타 만료 URL)인 기존 공연을 스크랩+Blob영구화로 복구합니다.
// 반환: { filled(Blob저장 성공), scraped(스크랩 성공), targets(대상 수), blobEnv(Blob설정 감지) }
async function runPosterBackfill(db: any, FieldValue: any, limit: number) {
  const snap = await db.collection("events").get();
  const targets = snap.docs
    .map((d: any) => ({ id: d.id, ...d.data() }))
    .filter((ev: any) => {
      if (ev.posterUnavailable) return false; // 원본 게시물 삭제로 복구 불가 표시 → 재시도 안 함
      const p = String(ev.posterUrl || "");
      const needs = !p.trim() || /cdninstagram|fbcdn|instagram/.test(p); // 없음 또는 만료위험 인스타 URL
      return needs && String(ev.instagramUrl || "").trim();
    })
    .slice(0, limit);

  let filled = 0;
  let scrapedOk = 0;
  for (const ev of targets) {
    const scraped = await scrapePosterUrl(ev.instagramUrl);
    if (scraped) scrapedOk++;
    const persisted = await persistPosterImage(scraped);
    // 영구 저장(Firebase Storage / Vercel Blob) URL로 바뀐 경우에만 갱신 (인스타→인스타면 스킵)
    if (persisted && /firebasestorage\.googleapis\.com|storage\.googleapis\.com|blob\.vercel-storage\.com/.test(persisted)) {
      await db.collection("events").doc(ev.id).update({ posterUrl: persisted, updatedAt: FieldValue.serverTimestamp() });
      filled++;
    }
  }
  return {
    filled,
    scraped: scrapedOk,
    targets: targets.length,
    storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || "(미설정)",
    lastError: getLastPersistError(),
  };
}

// 인스타 단일 게시물에서 포스터 이미지 URL 추출 (Apify instagram-scraper)
async function scrapePosterUrl(instagramUrl: string): Promise<string> {
  if (!instagramUrl || !process.env.APIFY_API_TOKEN) return "";
  try {
    const res = await fetch(
      `https://api.apify.com/v2/acts/apify~instagram-scraper/run-sync-get-dataset-items?token=${process.env.APIFY_API_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ directUrls: [instagramUrl], resultsType: "details" }),
      }
    );
    if (!res.ok) return "";
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return "";
    return data[0].displayUrl || data[0].videoUrl || "";
  } catch (error) {
    console.warn("[CRON] 단일 포스터 스크랩 실패:", error);
    return "";
  }
}

// 예매 오픈 일시(ticketOpenAt) 자동 백필 — 예정 공연 중 ticketOpenAt 이 비어있고 아직 시도 안 한 건의
// 저장된 캡션(raw_posts)을 강화된 프롬프트로 재파싱해 자동 추출합니다. OpenAI만 사용(거의 무료).
// 한계: 예매 일시가 '글(캡션)'에 적혀 있을 때만 채워집니다. 예매가 '프로필 링크' 뒤에만 있으면 못 채움.
// 재시도 방지 플래그(ticketOpenBackfilledAt)로 같은 공연을 매일 재파싱하지 않습니다(비용 보호).
async function backfillTicketOpen(db: any, FieldValue: any, openai: OpenAI, limit = 10): Promise<number> {
  const today = new Date().toISOString().slice(0, 10);
  const snap = await db.collection("events").get();
  const targets = snap.docs
    .map((d: any) => ({ id: d.id, ref: d.ref, ...d.data() }))
    .filter(
      (ev: any) =>
        (ev.endDate || ev.date || "") >= today &&
        !String(ev.ticketOpenAt || "").trim() &&
        !ev.ticketOpenBackfilledAt &&
        String(ev.instagramUrl || "").trim()
    )
    .slice(0, limit);

  let filled = 0;
  for (const ev of targets) {
    try {
      // 저장된 캡션 우선(무료). 없으면 Apify 단일 게시물로 폴백.
      let caption = "";
      const rp = await db.collection("raw_posts").where("instaLink", "==", ev.instagramUrl).limit(1).get();
      if (!rp.empty) caption = String(rp.docs[0].data().caption || "");
      if (!caption.trim() && process.env.APIFY_API_TOKEN) {
        const res = await fetch(
          `https://api.apify.com/v2/acts/apify~instagram-scraper/run-sync-get-dataset-items?token=${process.env.APIFY_API_TOKEN}`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ directUrls: [ev.instagramUrl], resultsType: "details" }) }
        );
        if (res.ok) {
          const data = await res.json();
          caption = Array.isArray(data) && data[0] ? String(data[0].caption || "") : "";
        }
      }
      // 재시도 방지 마킹 (캡션 유무와 무관 — 비용/루프 보호)
      await ev.ref.update({ ticketOpenBackfilledAt: FieldValue.serverTimestamp() }).catch(() => {});
      if (!caption.trim()) continue;

      const aiRes = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: buildEventExtractionPrompt(`[게시물 0]\n- 캡션: ${caption}`, "") }],
        response_format: { type: "json_object" },
      });
      const parsed = sanitizeParsedEvent(JSON.parse(aiRes.choices[0].message.content || "{}"));
      if (parsed.ticketOpenAt) {
        await ev.ref.update({ ticketOpenAt: parsed.ticketOpenAt, updatedAt: FieldValue.serverTimestamp() });
        filled++;
        console.log(`[CRON] ticketOpenAt 백필: "${ev.title}" → ${parsed.ticketOpenAt}`);
      }
    } catch (e) {
      console.warn(`[CRON] ticketOpenAt 백필 실패 (${ev.id}):`, e);
    }
  }
  return filled;
}

// 사용자가 '찜할 때 인스타 선택입력'으로 보낸 요청(artist_requests) 중, 핸들이 파싱된
// pending 요청을 자동으로 source_accounts 에 등록합니다(관리자 승인 불필요).
// 추측이 아니라 '사용자가 직접 준 핸들'만 쓰므로 오수집 위험이 낮고, 이후 이 크론 실행에서
// 바로 수집됩니다. 악용(대형 계정 다량 등록으로 Apify 비용↑) 방지로 실행당 상한을 둡니다.
// 특정 uid 의 모든 푸시 구독에 직접 알림(요청 접수 확인 등). 실패는 삼킴.
async function pushToUid(db: any, uid: string, msg: { title: string; body: string; url?: string; tag?: string }): Promise<void> {
  if (!uid) return;
  const { getAdminMessaging } = await import("@/lib/firebase/admin");
  const messaging = await getAdminMessaging();
  if (!messaging?.sendEach) return;
  const subs = await db.collection("pushSubscriptions").where("uid", "==", uid).get();
  if (subs.empty) return;
  const url = msg.url || "/";
  const messages = subs.docs.map((s: any) => {
    const token = s.data().token || s.id;
    return {
      token,
      notification: { title: msg.title, body: msg.body },
      data: { url, title: msg.title, body: msg.body, tag: msg.tag || "lcm-req" },
      webpush: { fcmOptions: { link: url }, notification: { icon: "/icons/icon-192.png", badge: "/icons/icon-192.png" } },
    };
  });
  await messaging.sendEach(messages).catch(() => {});
}

async function autoAddRequestedSources(db: any, FieldValue: any): Promise<number> {
  const MAX_PER_RUN = 10;
  const reqSnap = await db.collection("artist_requests").where("status", "==", "pending").get();
  if (reqSnap.empty) return 0;

  let added = 0;
  for (const doc of reqSnap.docs) {
    if (added >= MAX_PER_RUN) break;
    const r = doc.data();
    // submitArtistRequest 가 parseInstagramHandle 로 저장해 둔 핸들. 없으면 관리자 몫으로 남김.
    const handle = String(r.accountName || "").trim().toLowerCase().replace(/[^a-z0-9._]/g, "");
    if (!handle) continue;

    const exists = await db.collection("source_accounts").where("accountName", "==", handle).limit(1).get();
    if (!exists.empty) {
      await doc.ref.update({ status: "approved", autoAdded: true, resolvedAt: FieldValue.serverTimestamp() }).catch(() => {});
      continue;
    }

    await db.collection("source_accounts").add({
      accountName: handle,
      category: "밴드",
      isActive: true,
      addedViaRequest: true,
      requestedArtistName: String(r.artistName || "").slice(0, 100),
      createdAt: FieldValue.serverTimestamp(),
    });
    await doc.ref.update({ status: "approved", autoAdded: true, resolvedAt: FieldValue.serverTimestamp() }).catch(() => {});
    added++;

    // 요청자에게 접수 확인 푸시 (새 공연 알림은 수집되면 별도로 감).
    await pushToUid(db, String(r.uid || ""), {
      title: "🔔 요청하신 아티스트 등록 완료",
      body: `${r.artistName || "@" + handle} 공연을 찾기 시작했어요. 새 공연이 올라오면 알려드릴게요.`,
      tag: `req-${handle}`,
    }).catch(() => {});

    // 관리자 가시성 — 잘못 추가됐으면 /admin 에서 끄거나 삭제할 수 있게 디스코드 알림.
    const label = r.artistName ? `${r.artistName} · @${handle}` : `@${handle}`;
    await sendAdminAlert("🤖 사용자 요청 자동 소스 추가", [
      `${label}  [밴드]`,
      `https://www.instagram.com/${handle}/`,
      "엉뚱하면 /admin 소스 목록에서 끄거나 삭제하세요.",
    ]).catch(() => {});
  }
  return added;
}

type PostInput = { instaLink: string; caption: string; posterUrl: string };
type SourceCtx = { accountId: string; accountName: string; category: string };
type PostResult = { status: string; reason?: string; title?: string };

// 게시물 1개만 AI로 판별합니다. (예전엔 새 게시물 여러 개 중 공연 1건만 골라
// 나머지를 "본 글"로 저장해, 같은 계정의 다른 공연 공지가 영영 누락됐음 — 롤링홀 1월 공연 3건 등)
async function extractEventFromPost(openai: OpenAI, post: PostInput, accountName: string): Promise<ParsedEventInfo> {
  const aiRes = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: buildEventExtractionPrompt(`[게시물 0]\n- 캡션: ${post.caption}`, accountName) }],
    response_format: { type: "json_object" },
  });
  return sanitizeParsedEvent(JSON.parse(aiRes.choices[0].message.content || "{}"));
}

// AI 판단 결과에 따라 분기:
//   정보 부족 → 수집 안 함 / 기존 공연과 동일 → 병합 업데이트 / 완전 → 자동 발행 / 장소만 누락 → 승인 큐
// existingEvents는 이 실행 동안 공유되며 새로 발행한 공연이 추가됩니다(같은 실행 안 중복 방지).
async function processParsedPost(
  db: any,
  FieldValue: any,
  openai: OpenAI,
  existingEvents: ConcertRecord[],
  src: SourceCtx,
  post: PostInput,
  rawPostId: string,
  parsedInfo: ParsedEventInfo,
  notify = true
): Promise<PostResult> {
  const { accountName } = src;
  // 페스티벌 공식 계정 출처 → 공식 포스터/라인업 우선 + 잠금 (밴드 공지 덮어쓰기 방지)
  const isOfficialFestival = src.category === "페스티벌";
  const realPost = post;

  // AI가 회차 공연("12월 24일, 25일")을 기간(endDate)으로 준 경우 보정: 페스티벌이 아닌 공연의 짧은 기간은 하루씩 회차로,
  // 긴 기간(5일↑)은 모집기간·시즌 같은 오추출이라 수집하지 않음(에머겐자 1/1~2/28).
  // ponytail: 5일↑ 장기 공연(뮤지컬 등)도 같이 걸러짐 — 인디 공연 위주라 감수, 필요하면 승인 큐로.
  const span = getDateRange(parsedInfo);
  if (parsedInfo.chosenIndex !== -1 && !parsedInfo.performances?.length && span.end > span.start && !looksLikeFestival(parsedInfo)) {
    const days = Math.round((Date.parse(span.end) - Date.parse(span.start)) / 864e5);
    if (days > 3) {
      console.log(`[CRON][${accountName}] 페스티벌 아닌 ${days + 1}일 기간 → 오추출로 보고 수집 생략: "${parsedInfo.title}"`);
      return { status: "skip", reason: "long non-festival range", title: parsedInfo.title };
    }
    const performances = Array.from({ length: days + 1 }, (_, i) => ({
      date: new Date(Date.parse(span.start) + i * 864e5).toISOString().slice(0, 10),
      time: parsedInfo.time,
      venueName: parsedInfo.venueName,
    }));
    parsedInfo = { ...parsedInfo, endDate: "", performances };
  }

  if (parsedInfo.chosenIndex === -1) {
    console.log(`[CRON][${accountName}] 공연 게시물 아님으로 판별 → 수집 생략`);
    return { status: "skip", reason: "not concert post" };
  } else if (!hasMinimumEventInfo(parsedInfo)) {
    // 최소 기준(제목+날짜) 미달 → 아예 수집하지 않음
    console.log(`[CRON][${accountName}] 정보 부족(제목/날짜 누락) → 수집 생략`);
    return { status: "skip", reason: "insufficient info" };
  } else if ((parsedInfo.performances || []).length >= 2) {
    // 회차 공연(이틀 공연·지역 투어)은 첫날~막날 "기간"이 아니라 회차마다 별도 공연으로 등록합니다.
    // 지난 회차는 건너뛰고, 관심 아티스트 알림은 첫 회차에서만 보냅니다.
    // ponytail: 회차마다 포스터를 따로 영구화함(중복 업로드) — 투어가 많아지면 한 번 올리고 URL 공유.
    const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const runs = parsedInfo.performances.filter((p) => normalizeDateString(p.date) >= today);
    if (!runs.length) return { status: "skip", reason: "past performances" };
    const results: PostResult[] = [];
    for (const [i, p] of runs.entries()) {
      const one: ParsedEventInfo = {
        ...parsedInfo,
        date: p.date,
        endDate: "",
        time: p.time,
        venueName: p.venueName || parsedInfo.venueName,
        dayLineups: [],
        performances: [],
      };
      results.push(await processParsedPost(db, FieldValue, openai, existingEvents, src, post, rawPostId, one, notify && i === 0));
    }
    return results.find((r) => r.status !== "skip") ?? results[0];
  } else {

    // 날짜 범위 복원: "8.14~16" 형태가 date에 들어온 경우 endDate 도출
    const range = extractDateRange(parsedInfo.date);
    const incoming: ConcertRecord = {
      title: parsedInfo.title,
      date: range.start || normalizeDateString(parsedInfo.date),
      endDate: normalizeDateString(parsedInfo.endDate) || range.end,
      time: parsedInfo.time,
      // 장소 정규화: 별칭 통일 + 쓰레기 값("지하" 등) 제거.
      // 장소가 비고 공연장 계정이면 그 공연장으로 채움 (공연장 글은 대개 자기 공연장 공연)
      venueName:
        canonicalVenueName(parsedInfo.venueName) ||
        (src.category === "공연장" ? venueForAccount(accountName) : ""),
      artistNames: parsedInfo.artistNames,
      sourceUrl: parsedInfo.ticketUrl,
      instagramUrl: realPost.instaLink || "",
      price: parsedInfo.price,
      // 대표 이미지가 실제 포스터일 때만 사용 (티켓정보/타임테이블/안내카드면 비움 → 잘못된 포스터 방지).
      // 포스터가 비어 있으면 단일 게시물에서 추가 스크랩 후 영구화 (포스터 없는 공연 방지)
      posterUrl: parsedInfo.imageIsPoster === false
        ? ""
        : await persistPosterImage(
            realPost.posterUrl || (await scrapePosterUrl(realPost.instaLink)) || ""
          ),
      ticketOpenAt: parsedInfo.ticketOpenAt || "",
      dayLineups: parsedInfo.dayLineups.map((d) => ({
        date: normalizeDateString(d.date),
        artists: d.artists,
      })).filter((d) => d.date),
    };

    // 해외 공연/페스티벌은 저장하지 않음 (국내 인디씬만 수집)
    if (!isKoreanEvent(incoming as any)) {
      console.log(`[CRON][${accountName}] 해외 공연으로 판별 → 수집 생략: "${incoming.title}"`);
      return { status: "skip", reason: "overseas" };
    }

    // 날짜 오추출 차단: 캡션에 그 날짜(일) 숫자가 아예 없거나(AI가 지어냄),
    // 캡션의 요일과 날짜의 요일이 다르면(대개 월 없는 지난 공연을 미래로 옮긴 것) 수집 생략
    if (captionLacksDay(realPost.caption, incoming.date || "") || dateContradictsWeekday(realPost.caption, incoming.date || "")) {
      console.log(`[CRON][${accountName}] 캡션에 근거 없는 날짜 → 수집 생략: "${incoming.title}" ${incoming.date}`);
      return { status: "skip", reason: "date not supported by caption", title: incoming.title };
    }

    // 공식 전용 페스티벌(예: 블록파티)은 공식 계정 글에서만 수집합니다.
    // 밴드·공연장 계정이 "○○ 나가요/함께합니다"라며 올린 글은 같은 제목이어도 생략.
    if (isNonOfficialFestivalPost(incoming.title, accountName)) {
      console.log(`[CRON][${accountName}] 공식 계정 아님 → 공식 전용 페스티벌 수집 생략: "${incoming.title}"`);
      return { status: "skip", reason: "non-official festival source", title: incoming.title };
    }

    // 프리퀄/사전공연(부스트업·프리쇼 등)이 본 행사(메인 페스티벌)의 날짜·장소를
    // 그대로 빌려온 오추출 처리: 같은 날짜+장소의 기존 "본 행사" 이벤트가 있으면
    // 캡션에서 뽑은 날짜를 신뢰하지 않고, 포스터 이미지를 실제로 확인해
    // 프리퀄 자신의 진짜 날짜/장소를 복원합니다.
    //   · 이미지에서 (본 행사와) 다른 날짜를 찾으면 → 그 날짜로 교체해 별도 공연으로 수집.
    //   · 이미지로도 확정 못 하면 → 메인 일정을 도용한 가짜이므로 수집 생략.
    // (진짜 프리퀄은 자기만의 날짜·장소를 가지므로 애초에 이 조건에 안 걸립니다.)
    if (isPrequelTitle(incoming.title) && incoming.date && incoming.venueName) {
      const stealsMainSchedule = existingEvents.some(
        (ev) =>
          !isPrequelTitle(ev.title) &&
          normalizeDateString(ev.date) === incoming.date &&
          !!normalizeVenueKey(ev.venueName) &&
          normalizeVenueKey(ev.venueName) === normalizeVenueKey(incoming.venueName)
      );
      if (stealsMainSchedule) {
        const stolenDate = incoming.date;
        const poster = await extractScheduleFromPoster(openai, realPost.posterUrl || "", incoming.title);
        if (poster.date && poster.date !== stolenDate) {
          // 이미지에서 프리퀄 자신의 날짜 확인 → 그 날짜/장소로 교체 후 별도 공연으로 진행
          incoming.date = poster.date;
          incoming.endDate = poster.endDate && poster.endDate !== poster.date ? poster.endDate : "";
          incoming.venueName = poster.venue ? canonicalVenueName(poster.venue) || poster.venue : "";
          console.log(`[CRON][${accountName}] 🖼️ 프리퀄 날짜 이미지 복원: "${incoming.title}" → ${incoming.date} @${incoming.venueName || "장소미정"}`);
        } else {
          console.log(`[CRON][${accountName}] 프리퀄이 본 행사 일정 도용(이미지로도 확정 불가) → 수집 생략: "${incoming.title}"`);
          return { status: "skip", reason: "prequel borrowed main schedule", title: incoming.title };
        }
      }
    }

    // 같은 공연이 이미 등록되어 있으면 → 병합 업데이트 (페스티벌 라인업 추가/수정 자동 반영)
    const matched = existingEvents.find((ev) => isSameConcert(ev, incoming));

    // 시작 시각이 캡션에도 기존 공연에도 없으면 포스터 이미지에서 읽어 채움 (시각이 이미지에만 있는 포스터가 많음).
    // 여러 날 이어지는 행사는 날마다 시각이 달라 건너뜀.
    if (!incoming.time && !matched?.time && !incoming.endDate && incoming.posterUrl) {
      const fromPoster = await extractScheduleFromPoster(openai, incoming.posterUrl, incoming.title);
      if (fromPoster.time && (!fromPoster.date || fromPoster.date === incoming.date)) incoming.time = fromPoster.time;
    }

    if (matched && matched.id) {
      // 병합 전 라인업 스냅샷 — 새로 추가된 아티스트만 알림 대상으로 삼기 위함
      const beforeMerge = { artistNames: matched.artistNames, dayLineups: matched.dayLineups };
      const merged = mergeConcerts(matched, incoming, { incomingIsOfficial: isOfficialFestival });
      // 재업로드 복원: 원본 삭제로 내려졌던(posterUnavailable) 공연에 새 포스터가 들어오면
      // 숨김 해제 + 새 포스터로 강제 교체(병합은 옛 만료 URL을 유지하므로 덮어씀).
      const incomingPersisted = /firebasestorage\.googleapis\.com|storage\.googleapis\.com|blob\.vercel-storage\.com/.test(
        incoming.posterUrl || ""
      );
      const restoring = (matched as any).posterUnavailable && incomingPersisted;
      await db.collection("events").doc(matched.id).update({
        ...merged,
        ...(restoring ? { posterUrl: incoming.posterUrl, posterUnavailable: FieldValue.delete() } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
      Object.assign(matched, merged);
      if (restoring) {
        console.log(`[CRON][${accountName}] ♻️ 재업로드 복원: "${merged.title}" (숨김 해제 + 포스터 갱신)`);
      }
      console.log(`[CRON][${accountName}] 🔄 기존 공연에 병합: "${merged.title}"`);
      // 기존 공연에 관심 아티스트가 라인업으로 새로 추가되면 그 아티스트만 알림 (실패해도 수집 유지)
      if (notify) await notifyMergedEventNewArtists(beforeMerge, merged, matched.id);
      return { status: "merged", title: merged.title };
    } else if (incoming.venueName) {
      // ✅ 완전한 정보(제목+날짜+장소) → events에 직접 등록 (자동 발행)
      const payload = {
        title: incoming.title,
        date: incoming.date,
        endDate: incoming.endDate || "",
        time: incoming.time || "",
        venueName: incoming.venueName,
        artistNames: incoming.artistNames || "",
        sourceUrl: incoming.sourceUrl || "",
        instagramUrl: incoming.instagramUrl || "",
        price: incoming.price || "",
        posterUrl: incoming.posterUrl || "",
        // 공식 페스티벌 계정 출처면 포스터 잠금 (이후 밴드 공지 글이 못 덮어씀)
        ...(isOfficialFestival && incoming.posterUrl ? { posterLocked: true } : {}),
        ticketOpenAt: incoming.ticketOpenAt || "",
        dayLineups: incoming.dayLineups || [],
        createdAt: FieldValue.serverTimestamp(),
        autoPublished: true, // 자동 발행 표시
      };
      const ref = await db.collection("events").add(payload);
      existingEvents.push({ id: ref.id, ...payload });
      console.log(`[CRON][${accountName}] ✅ 자동 발행 완료: "${incoming.title}"`);
      // 좋아요(관심) 아티스트가 출연하면 구독자에게 새 공연 푸시 (실패해도 수집 흐름 유지)
      if (notify) await notifyNewEventFromRecord(incoming, ref.id);
      return { status: "auto-published", title: incoming.title };
    } else {
      // ⏳ 제목+날짜는 있으나 장소 누락 → candidate_events로 (수동 승인 대기)
      await db.collection("candidate_events").add({
        rawPostId,
        sourceAccountId: src.accountId,
        sourceAccountName: accountName,
        instaLink: realPost.instaLink,
        caption: realPost.caption,
        posterUrl: realPost.posterUrl,
        parsedTitle: incoming.title || "",
        parsedDate: incoming.date || "",
        parsedEndDate: incoming.endDate || "",
        parsedTime: incoming.time || "",
        parsedVenue: "",
        parsedArtists: incoming.artistNames || "",
        parsedTicket: incoming.sourceUrl || "",
        parsedPrice: incoming.price || "",
        parsedDayLineups: incoming.dayLineups || [],
        confidence: 0.9,
        notes: "Cron Job: 장소 정보 누락으로 수동 승인 필요",
        createdAt: FieldValue.serverTimestamp(),
      });
      console.log(`[CRON][${accountName}] ⏳ 승인 큐 상신: "${incoming.title}" (장소 누락)`);
      return { status: "queued", title: incoming.title };
    }
  }
}

// 재추출: 예전 "계정당 1건만 추출" 때문에 묻힌 raw_posts를 저장된 캡션으로 다시 판별합니다(Apify 비용 없음).
// 이미 공연/승인대기로 이어진 게시물과 지난 공연은 건너뛰고, 처리한 글엔 reparsedAt을 남겨 반복하지 않습니다.
async function reparseMissedPosts(db: any, FieldValue: any, openai: OpenAI, since: Date, limit: number) {
  const [eventsSnap, candSnap, rawSnap, srcSnap] = await Promise.all([
    db.collection("events").get(),
    db.collection("candidate_events").get(),
    db.collection("raw_posts").where("fetchedAt", ">=", since).get(),
    db.collection("source_accounts").get(),
  ]);
  const existingEvents: ConcertRecord[] = eventsSnap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
  const used = new Set<string>(
    [
      ...existingEvents.map((e: any) => e.instagramUrl),
      ...candSnap.docs.map((d: any) => d.data().instaLink),
    ].filter(Boolean)
  );
  const categoryById = new Map<string, string>(srcSnap.docs.map((d: any) => [d.id, d.data().category || ""]));
  const pending = rawSnap.docs.filter((d: any) => !d.data().reparsedAt && !used.has(d.data().instaLink));
  const batch = pending.slice(0, limit);
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const tally: Record<string, number> = {};
  const found: string[] = [];

  for (let i = 0; i < batch.length; i += 12) {
    const chunk = batch.slice(i, i + 12);
    const parsed = await Promise.all(
      chunk.map((d: any) => extractEventFromPost(openai, d.data(), d.data().sourceAccountName))
    );
    for (let j = 0; j < chunk.length; j++) {
      const raw = chunk[j].data();
      const info = parsed[j];
      const end = normalizeDateString(info.endDate) || normalizeDateString(info.date);
      // 오래된 raw_posts엔 sourceAccountId가 없는 경우가 있음(undefined는 Firestore 저장 불가)
      const src = {
        accountId: raw.sourceAccountId || "",
        accountName: raw.sourceAccountName || "",
        category: categoryById.get(raw.sourceAccountId) || "",
      };
      let r: PostResult;
      try {
        r =
          info.chosenIndex !== -1 && end && end < today
            ? { status: "skip", reason: "past" }
            : await processParsedPost(db, FieldValue, openai, existingEvents, src, raw, chunk[j].id, info);
      } catch (e) {
        // 게시물 하나의 오류로 배치 전체가 멈추지 않게 기록만 하고 다음으로
        console.error(`[REPARSE] ${raw.instaLink} 처리 실패:`, e);
        r = { status: "skip", reason: "error" };
      }
      await chunk[j].ref.update({ reparsedAt: FieldValue.serverTimestamp() });
      tally[r.reason || r.status] = (tally[r.reason || r.status] || 0) + 1;
      if (r.title && r.status !== "skip") found.push(`${r.status}: ${r.title}`);
    }
  }
  return { pending: pending.length, processed: batch.length, remaining: pending.length - batch.length, tally, found };
}

// Vercel Cron Job 또는 외부 스케줄러에서 GET으로 호출합니다.
// 보안을 위해 CRON_SECRET 과 일치하는 secret 파라미터가 있어야 실행됩니다.
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const querySecret = searchParams.get("secret");
  const authHeader = req.headers.get("authorization");
  const cronSecret = process.env.CRON_SECRET;

  const isAuthorized =
    !!cronSecret &&
    (querySecret === cronSecret || authHeader === `Bearer ${cronSecret}`);

  if (!isAuthorized) {
    console.error("[CRON] 인증 실패 - secret 불일치 또는 CRON_SECRET 환경변수 미설정");
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  // 어드민 전용 배포(ADMIN_ENABLED=true)에서는 수집 크론을 실행하지 않습니다.
  // (본 사이트 배포에서만 크론이 돌도록 — 별도 어드민 프로젝트와 수집 중복 방지)
  if (process.env.ADMIN_ENABLED === "true") {
    return NextResponse.json({ success: true, message: "어드민 배포에서는 수집 크론을 실행하지 않습니다." });
  }

  // 환경변수 사전 검증
  if (!process.env.APIFY_API_TOKEN) {
    console.error("[CRON] APIFY_API_TOKEN 환경변수 누락");
    return NextResponse.json({ success: false, error: "APIFY_API_TOKEN missing" }, { status: 500 });
  }
  if (!process.env.OPENAI_API_KEY) {
    console.error("[CRON] OPENAI_API_KEY 환경변수 누락");
    return NextResponse.json({ success: false, error: "OPENAI_API_KEY missing" }, { status: 500 });
  }

  try {
    // firebase-admin은 런타임에만 동적으로 로드 (빌드 타임 에러 방지)
    const { getAdminDb } = await import("@/lib/firebase/admin");
    const { FieldValue } = await import("firebase-admin/firestore");
    const db = await getAdminDb();

    // Admin DB 초기화 실패 체크
    if (!db || !db.collection) {
      console.error("[CRON] Firebase Admin DB 초기화 실패 - 환경변수(FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY) 확인 필요");
      return NextResponse.json({ success: false, error: "Firebase Admin init failed" }, { status: 500 });
    }

    // 백필 전용 모드: 전체 계정 스크랩 없이 빈/만료 포스터만 Blob로 영구 복구합니다.
    //   GET /api/cron/fetch-sns?secret=...&backfillOnly=1&limit=60
    if (searchParams.get("backfillOnly") === "1") {
      const limit = Math.min(Number(searchParams.get("limit")) || 30, 80);
      const result = await runPosterBackfill(db, FieldValue, limit);
      return NextResponse.json({ success: true, mode: "backfillOnly", limit, ...result });
    }

    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

    // 재추출 모드: GET /api/cron/fetch-sns?reparse=1&since=2026-10-01&limit=40 (remaining이 0이 될 때까지 반복 호출)
    if (searchParams.get("reparse") === "1") {
      const since = new Date(searchParams.get("since") || "2026-10-01");
      // 호출마다 events·raw_posts 전체를 읽으므로(약 2천 읽기) 한 번에 많이 처리해 호출 수를 줄임
      const limit = Math.min(Number(searchParams.get("limit")) || 40, 250);
      return NextResponse.json({ success: true, mode: "reparse", ...(await reparseMissedPosts(db, FieldValue, openai, since, limit)) });
    }

    // 0. 사용자가 인스타 핸들과 함께 보낸 아티스트 요청을 자동 소스 등록 (이번 실행에서 바로 수집)
    const autoAdded = await autoAddRequestedSources(db, FieldValue).catch((e) => {
      console.warn("[CRON] 요청 자동 소스 추가 실패:", e);
      return 0;
    });
    if (autoAdded) console.log(`[CRON] 사용자 요청 자동 소스 추가: ${autoAdded}건`);

    // 1. 활성화된(isActive = true) 타겟 계정 목록 불러오기 (Admin SDK 사용)
    const sourcesSnap = await db
      .collection("source_accounts")
      .where("isActive", "==", true)
      .get();

    if (sourcesSnap.empty) {
      console.log("[CRON] 수집할 활성 계정이 없습니다.");
      return NextResponse.json({ success: true, message: "수집할 활성 계정이 없습니다." });
    }

    // 계정이 많아 300초 안에 전부 못 돌면, 매번 앞쪽(doc ID 순) 계정만 처리되고
    // 뒤쪽 계정은 영영 수집 안 되는 starvation이 생깁니다(실측: 절반이 2~6개월 방치).
    // → 가장 오래 수집 안 된(lastFetchedAt 오래됨/없음) 계정부터 처리해, 타임아웃이 나도
    //   방치된 계정이 우선 갱신되도록 매 실행 순서를 회전시킵니다.
    const lastFetchedSeconds = (d: any) =>
      d.data().lastFetchedAt?.seconds ?? d.data().lastFetchedAt?._seconds ?? 0;
    // Apify 무료 $5/월(계정 1회 $0.0026) 안에 맞추려고 계정당 36시간에 한 번만 수집.
    // (제한 없을 땐 하루 5패스 × 약 20계정 = 월 $7~11로 한도 초과 → 수집 중단)
    const REFETCH_AFTER_SECONDS = 36 * 60 * 60;
    const nowSeconds = Date.now() / 1000;
    const orderedDocs = [...sourcesSnap.docs]
      .filter((d) => nowSeconds - lastFetchedSeconds(d) >= REFETCH_AFTER_SECONDS)
      .sort((a, b) => lastFetchedSeconds(a) - lastFetchedSeconds(b));

    // 기존 events 목록 로드 (중복 체크 + 병합용)
    const existingEventsSnap = await db.collection("events").get();
    const existingEvents: ConcertRecord[] = existingEventsSnap.docs.map((d: any) => ({
      id: d.id,
      ...d.data(),
    }));

    const results = [];
    let newCandidateCount = 0;
    let autoPublishCount = 0;
    let mergedCount = 0;
    let skippedCount = 0;
    let viaGraphCount = 0; // 공식 API로 가져온 계정 수 (나머지는 Apify)
    let graphTokenError = ""; // 공식 API 토큰 만료·무효 시 관리자 알림용

    for (const docSnap of orderedDocs) {
      const accountData = docSnap.data();
      const accountId = docSnap.id;
      const accountName = accountData.accountName;

      try {
        console.log(`[CRON][${accountName}] 크롤링 시작...`);

        // [STEP 1] 최근 게시물: 인스타 공식 API(무료) 우선, 안 되면(미설정·개인 계정·오류) Apify(유료)
        let realPosts: PostInput[];
        const graph = await fetchLatestPostsViaGraph(accountName);
        if (graph.ok) {
          realPosts = graph.posts;
          viaGraphCount++;
        } else {
          if (graph.reason === "token") graphTokenError = graph.detail || "token";
          else if (graph.reason !== "unconfigured") console.log(`[CRON][${accountName}] 공식 API 불가(${graph.reason}) → Apify: ${graph.detail || ""}`);

          const apifyRes = await fetch(
            `https://api.apify.com/v2/acts/apify~instagram-profile-scraper/run-sync-get-dataset-items?token=${process.env.APIFY_API_TOKEN}`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                usernames: [accountName],
                resultsLimit: 3,
              }),
            }
          );

          if (!apifyRes.ok) {
            console.error(`[CRON][${accountName}] Apify 크롤링 실패: ${apifyRes.status} ${apifyRes.statusText}`);
            results.push({ accountName, status: "error", error: `Apify ${apifyRes.status}` });
            continue;
          }

          const apifyData = await apifyRes.json();
          const profileData = Array.isArray(apifyData) ? apifyData[0] : null;
          realPosts = (profileData?.latestPosts ?? []).slice(0, 10).map((p: any) => ({
            instaLink: p.url ?? `https://www.instagram.com/p/${p.shortCode}/`,
            caption: p.caption ?? "",
            posterUrl: p.displayUrl ?? p.thumbnailUrl ?? "",
          }));
        }

        // 게시물 조회 성공 → 결과(신규/중복/없음)와 무관하게 "방문함"으로 즉시 표시.
        // starvation 회전 정렬(stalest-first)의 기준값이므로 모든 경로에서 갱신돼야 합니다.
        await db
          .collection("source_accounts")
          .doc(accountId)
          .update({ lastFetchedAt: FieldValue.serverTimestamp() })
          .catch(() => {});

        if (realPosts.length === 0) {
          console.log(`[CRON][${accountName}] 최근 게시물이 없습니다.`);
          results.push({ accountName, status: "skip", reason: "no posts" });
          continue;
        }

        // [중복 검사] 이미 raw_posts에 존재하는 게시물 제외
        const newPosts = [];
        for (const p of realPosts) {
          const existing = await db
            .collection("raw_posts")
            .where("instaLink", "==", p.instaLink)
            .limit(1)
            .get();
          if (existing.empty) {
            newPosts.push(p);
          }
        }

        if (newPosts.length === 0) {
          console.log(`[CRON][${accountName}] 모든 최근 게시물이 이미 수집됨. 건너뜁니다.`);
          results.push({ accountName, status: "skip", reason: "all duplicates" });
          continue;
        }

        // [STEP 2] 게시물마다 따로 AI 판별(병렬) → 순서대로 등록/병합.
        // 처리를 마친 게시물만 raw_posts에 저장하므로, 타임아웃 등으로 끊겨도 남은 게시물은 다음 방문 때 다시 처리됩니다.
        const src: SourceCtx = { accountId, accountName, category: accountData.category || "" };
        const parsedList = await Promise.all(newPosts.map((p) => extractEventFromPost(openai, p, accountName)));
        for (let i = 0; i < newPosts.length; i++) {
          const post = newPosts[i];
          const rawRef = db.collection("raw_posts").doc();
          const r = await processParsedPost(db, FieldValue, openai, existingEvents, src, post, rawRef.id, parsedList[i]);
          await rawRef.set({
            sourceAccountId: accountId,
            sourceAccountName: accountName,
            instaLink: post.instaLink,
            caption: post.caption,
            posterUrl: post.posterUrl,
            fetchedAt: FieldValue.serverTimestamp(),
          });
          if (r.status === "auto-published") autoPublishCount++;
          else if (r.status === "merged") mergedCount++;
          else if (r.status === "queued") newCandidateCount++;
          else if (r.reason !== "not concert post") skippedCount++;
          if (r.reason !== "not concert post") results.push({ accountName, ...r });
        }

      } catch (accountError: any) {
        console.error(`[CRON][${accountName}] 처리 중 오류:`, accountError.message);
        results.push({ accountName, status: "error", error: accountError.message });
      }
    }

    // [백필] 빈/만료(인스타 URL) 포스터를 Blob로 영구 복구 (실행당 최대 18건).
    let backfilledPosters = 0;
    try {
      backfilledPosters = (await runPosterBackfill(db, FieldValue, 18)).filled;
      if (backfilledPosters > 0) console.log(`[CRON] 포스터 백필 ${backfilledPosters}건 완료`);
    } catch (backfillError) {
      console.warn("[CRON] 포스터 백필 실패 (무시하고 계속):", backfillError);
    }

    // [백필] 예매 오픈 일시 자동 추출 — 저장 캡션 재파싱(실행당 최대 10건, OpenAI만)
    try {
      const n = await backfillTicketOpen(db, FieldValue, openai, 10);
      if (n > 0) console.log(`[CRON] 예매오픈 백필 ${n}건 완료`);
    } catch (e) {
      console.warn("[CRON] 예매오픈 백필 실패 (무시하고 계속):", e);
    }

    // raw_posts 무한 증식 방지: 60일 지난 원본 게시물 정리 (실행당 최대 200건)
    try {
      const cutoff = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
      const oldPosts = await db
        .collection("raw_posts")
        .where("fetchedAt", "<", cutoff)
        .limit(200)
        .get();
      for (const oldDoc of oldPosts.docs) {
        await oldDoc.ref.delete();
      }
      if (oldPosts.size > 0) console.log(`[CRON] 오래된 raw_posts ${oldPosts.size}건 정리 완료`);
    } catch (cleanupError) {
      console.warn("[CRON] raw_posts 정리 실패 (무시하고 계속):", cleanupError);
    }

    // [알림] 새 아티스트 추가 요청 다이제스트를 관리자에게 발송 (하루 1회 크론 기준).
    let notifiedRequests = 0;
    try {
      notifiedRequests = await notifyPendingArtistRequests(db, FieldValue);
      if (notifiedRequests > 0) console.log(`[CRON] 아티스트 요청 알림 ${notifiedRequests}건 발송`);
    } catch (notifyError) {
      console.warn("[CRON] 아티스트 요청 알림 실패 (무시하고 계속):", notifyError);
    }

    // [알림] 계정별 오류가 있었으면 관리자에게 오류 요약 발송.
    const errored = results.filter((r: any) => r.status === "error");
    if (errored.length > 0) {
      await sendAdminAlert(
        `⚠️ 수집 크론 오류 ${errored.length}건`,
        [
          `${sourcesSnap.size}개 계정 중 ${errored.length}개에서 오류가 발생했어요.`,
          "",
          ...errored.map((r: any) => `· ${r.accountName}: ${r.error}`),
        ]
      );
    }

    // [알림] 공식 API 토큰이 만료·무효면 이번 실행은 전부 Apify(유료)로 대체됨 → 재발급 필요
    if (graphTokenError) {
      await sendAdminAlert("🔑 인스타 공식 API 토큰 오류 — Apify(유료)로 대체 수집 중", [
        `오류: ${graphTokenError}`,
        "토큰 재발급: node scripts/ig-graph-setup.mjs 실행 후 Vercel env IG_GRAPH_TOKEN 교체·재배포",
      ]);
    }

    const summary = `${sourcesSnap.size}개 계정 순회 완료(공식 API ${viaGraphCount}개). 자동 발행 ${autoPublishCount}건, 병합 ${mergedCount}건, 승인 대기 ${newCandidateCount}건, 정보 부족 생략 ${skippedCount}건, 포스터 백필 ${backfilledPosters}건, 요청 알림 ${notifiedRequests}건.`;
    console.log(`[CRON] ${summary}`);

    return NextResponse.json({
      success: true,
      message: summary,
      results,
    });

  } catch (error: any) {
    console.error("[CRON] 크론잡 실행 에러:", error);
    // 치명적 실패는 관리자에게 즉시 알림 (알림 실패는 무시).
    await sendAdminAlert("🚨 수집 크론 실행 실패", [
      "수집 크론이 도중에 중단됐어요.",
      "",
      `오류: ${error?.message || error}`,
    ]).catch(() => {});
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
