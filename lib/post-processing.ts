// 인스타 게시물 1건 → 공연 등록/병합/승인 큐. 크론(fetch-sns)과 계정 스캔(scan-account)이 함께 씁니다.
// (예전엔 scan-account가 이 흐름을 따로 복사해 두어 회차 분리·날짜 가드·프리퀄 검사가 빠져 있었음)
import type OpenAI from "openai";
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
import { isPersistedUrl, persistPosterImage } from "@/lib/poster";
import { isKoreanEvent } from "@/lib/events";
import { notifyNewEventFromRecord, notifyMergedEventNewArtists } from "@/lib/push-new-event";

// Apify 동기 실행 1건의 상한(초). 쿼리 timeout은 Apify 쪽 실행도 끝내 비용이 계속 나가지 않게 합니다.
export const APIFY_POST_TIMEOUT_SECONDS = 30;

// 인스타 단일 게시물에서 포스터 이미지 URL 추출 (Apify instagram-scraper)
export async function scrapePosterUrl(instagramUrl: string): Promise<string> {
  if (!instagramUrl || !process.env.APIFY_API_TOKEN) return "";
  try {
    const res = await fetch(
      `https://api.apify.com/v2/acts/apify~instagram-scraper/run-sync-get-dataset-items?token=${process.env.APIFY_API_TOKEN}&timeout=${APIFY_POST_TIMEOUT_SECONDS}`,
      {
        method: "POST",
        signal: AbortSignal.timeout(APIFY_POST_TIMEOUT_SECONDS * 1000),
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

export type PostInput = { instaLink: string; caption: string; posterUrl: string };
export type SourceCtx = { accountId: string; accountName: string; category: string };
export type PostResult = { status: string; reason?: string; title?: string };

// 게시물 1개만 AI로 판별합니다. (예전엔 새 게시물 여러 개 중 공연 1건만 골라
// 나머지를 "본 글"로 저장해, 같은 계정의 다른 공연 공지가 영영 누락됐음 — 롤링홀 1월 공연 3건 등)
export async function extractEventFromPost(openai: OpenAI, post: PostInput, accountName: string): Promise<ParsedEventInfo> {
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
export async function processParsedPost(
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
      // 여기서는 원본 URL만 두고, 영구 저장은 실제로 이 포스터를 쓰기로 정해진 뒤에 합니다.
      // (예전엔 여기서 바로 업로드해 생략·병합되는 글마다 안 쓰는 Blob이 쌓여 1GB를 채웠음)
      posterUrl: parsedInfo.imageIsPoster === false ? "" : realPost.posterUrl || "",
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

    // 이미 끝난 공연(종료일 기준, KST)은 등록하지 않음 — 프롬프트 규칙만으로는 지난 공연이 새어 들어옴
    const todayKST = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (getDateRange(incoming).end < todayKST) {
      console.log(`[CRON][${accountName}] 지난 공연 → 수집 생략: "${incoming.title}" ${incoming.date}`);
      return { status: "skip", reason: "past event", title: incoming.title };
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

    // 포스터가 비어 있으면 단일 게시물에서 추가 스크랩 (포스터 없는 공연 방지)
    if (!incoming.posterUrl && parsedInfo.imageIsPoster !== false && (matched || incoming.venueName)) {
      incoming.posterUrl = await scrapePosterUrl(realPost.instaLink);
    }

    // 시작 시각이 캡션에도 기존 공연에도 없으면 포스터 이미지에서 읽어 채움 (시각이 이미지에만 있는 포스터가 많음).
    // 여러 날 이어지는 행사는 날마다 시각이 달라 건너뜀.
    if (!incoming.time && !matched?.time && !incoming.endDate && incoming.posterUrl) {
      const fromPoster = await extractScheduleFromPoster(openai, incoming.posterUrl, incoming.title);
      if (fromPoster.time && (!fromPoster.date || fromPoster.date === incoming.date)) incoming.time = fromPoster.time;
    }

    if (matched && matched.id) {
      // 병합 전 라인업 스냅샷 — 새로 추가된 아티스트만 알림 대상으로 삼기 위함
      const beforeMerge = { artistNames: matched.artistNames, dayLineups: matched.dayLineups };
      let merged = mergeConcerts(matched, incoming, { incomingIsOfficial: isOfficialFestival });
      // 병합 결과가 새 포스터를 채택했을 때(또는 숨긴 공연 복원)만 영구 저장
      if (incoming.posterUrl && (merged.posterUrl === incoming.posterUrl || (matched as any).posterUnavailable)) {
        incoming.posterUrl = await persistPosterImage(incoming.posterUrl);
        // 저장에 실패하면 곧 만료될 인스타 주소로 기존 포스터를 덮지 않음
        const keepExisting = !isPersistedUrl(incoming.posterUrl) && !!matched.posterUrl;
        merged = mergeConcerts(matched, keepExisting ? { ...incoming, posterUrl: "" } : incoming, {
          incomingIsOfficial: isOfficialFestival,
        });
      }
      // 재업로드 복원: 원본 삭제로 내려졌던(posterUnavailable) 공연에 새 포스터가 들어오면
      // 숨김 해제 + 새 포스터로 강제 교체(병합은 옛 만료 URL을 유지하므로 덮어씀).
      const incomingPersisted = isPersistedUrl(incoming.posterUrl || "");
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
      incoming.posterUrl = await persistPosterImage(incoming.posterUrl || "");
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
        notes: `${src.accountId ? "Cron Job" : "scan-account"}: 장소 정보 누락으로 수동 승인 필요`,
        createdAt: FieldValue.serverTimestamp(),
      });
      console.log(`[CRON][${accountName}] ⏳ 승인 큐 상신: "${incoming.title}" (장소 누락)`);
      return { status: "queued", title: incoming.title };
    }
  }
}
