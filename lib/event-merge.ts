// 공연 중복 판정 + 병합 로직 — cron 파이프라인(서버), 관리자 페이지(클라이언트) 공용.
// 순수 함수만 포함합니다.

import { venueGroupKey, canonicalVenueName } from "./venues";
//
// 핵심 정책:
//  1) 같은 공연 판정: 날짜 겹침 + (제목 유사 | 같은 장소+라인업 겹침 | 라인업 대부분 일치)
//  2) 병합 시 한국어 표기 우선 (제목/장소)
//  3) 페스티벌 멀티데이: date~endDate 범위 + 날짜별 라인업(dayLineups) 누적 병합

export type DayLineup = { date: string; artists: string };

export type ConcertRecord = {
  id?: string;
  title?: string;
  date?: string;
  endDate?: string;
  time?: string;
  venueName?: string;
  artistNames?: string;
  sourceUrl?: string;
  instagramUrl?: string;
  price?: string;
  posterUrl?: string;
  // 공식 페스티벌 계정에서 받은 포스터는 잠금 — 밴드 공지 글이 덮어쓰지 못합니다.
  posterLocked?: boolean;
  timetableImageUrl?: string;
  ticketOpenAt?: string; // 티켓 예매 오픈 일시 "YYYY-MM-DD HH:mm"
  dayLineups?: DayLineup[];
};

export function normalizeDateString(value?: string): string {
  if (!value) return "";
  const match = String(value).match(/(\d{2,4})[./-](\d{1,2})[./-](\d{1,2})/);
  if (!match) return "";
  const [, y, m, d] = match;
  const year = y.length === 2 ? `20${y}` : y;
  return `${year}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

// 날짜 "범위" 인식 — "2026.8.14~16", "6/12-14", "8월 14일~16일", "2026-06-12 ~ 2026-06-14" 등.
// 멀티데이 페스티벌이 date 한 칸에 범위 문자열로 들어온 경우 endDate를 복원합니다.
export function extractDateRange(value?: string): { start: string; end: string } {
  const raw = String(value || "").trim();
  if (!raw) return { start: "", end: "" };

  // 시작일: "2026-06-12" 또는 "2026년 6월 12일" 표기 모두 인식
  let start = normalizeDateString(raw);
  if (!start) {
    const koreanStart = raw.match(/(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/);
    if (koreanStart) {
      start = `${koreanStart[1]}-${koreanStart[2].padStart(2, "0")}-${koreanStart[3].padStart(2, "0")}`;
    }
  }
  if (!start) return { start: "", end: "" };

  // 1) 완전한 날짜 두 개: "2026-06-12 ~ 2026-06-14", "6.12-6.14"
  const fullPair = raw.match(
    /(\d{2,4}[./-]\d{1,2}[./-]\d{1,2})\s*[~\-–—∼]\s*(\d{2,4}[./-]\d{1,2}[./-]\d{1,2})/
  );
  if (fullPair) {
    const end = normalizeDateString(fullPair[2]);
    return { start, end: end > start ? end : "" };
  }

  // 2) 월.일 짧은 종료: "8.14~9.2" (월/일), "6/12-14" (일만)
  const shortPair = raw.match(
    /\d{1,2}[./-](\d{1,2})\s*[~\-–—∼]\s*(?:(\d{1,2})[./-])?(\d{1,2})(?![./-]?\d)/
  );
  if (shortPair) {
    const year = start.slice(0, 4);
    const startMonth = start.slice(5, 7);
    const endMonth = shortPair[2] ? shortPair[2].padStart(2, "0") : startMonth;
    const endDay = shortPair[3].padStart(2, "0");
    const end = `${year}-${endMonth}-${endDay}`;
    return { start, end: end > start ? end : "" };
  }

  // 3) 한국어 표기: "6월 12일 ~ 14일", "8월 14일부터 16일까지"
  const korean = raw.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일?\s*(?:[~\-–—∼]|부터)\s*(?:(\d{1,2})\s*월\s*)?(\d{1,2})\s*일/);
  if (korean) {
    const year = start.slice(0, 4);
    const endMonth = (korean[3] || korean[1]).padStart(2, "0");
    const endDay = korean[4].padStart(2, "0");
    const end = `${year}-${endMonth}-${endDay}`;
    return { start, end: end > start ? end : "" };
  }

  return { start, end: "" };
}

export function normalizeConcertTitle(title: string): string {
  return title.toLowerCase().replace(/[\s\-_.,!?'"()\[\]]/g, "").replace(/[^\w가-힣]/g, "");
}

// 페스티벌 제목의 "회차/연도" 같은 변동 토큰을 제거한 핵심 제목.
// 같은 행사가 "제23회 자라섬재즈페스티벌" / "2026 자라섬재즈페스티벌"처럼
// 매년·매수집마다 다른 접두로 들어와도 같은 행사로 묶기 위함입니다.
// (연도가 달라 묶이면 안 되는 경우는 isSameConcert의 날짜 겹침 조건이 막아줍니다.)
export function festivalTitleCore(title: string): string {
  return normalizeConcertTitle(title)
    .replace(/제\d+회/g, "")          // 제23회
    .replace(/(?:19|20)\d{2}/g, "")   // 2026 등 연도
    .replace(/\d+(?:st|nd|rd|th)/g, "") // 23rd 등 영문 서수
    .replace(/^\d+/, "");             // 남은 선행 숫자(회차 표기)
}

// 페스티벌 한/영 동의어 그룹 — 한국어/영문 표기가 달라도 같은 행사로 묶습니다.
export const FESTIVAL_SYNONYM_GROUPS: string[][] = [
  ["펜타포트", "pentaport"],
  ["원유니버스", "oneuniverse"],
  ["dmz", "디엠지", "피스트레인", "peacetrain"],
  ["점프", "jumf", "전주얼티밋"],
  ["그랜드민트", "gmf", "grandmint"],
  ["뷰티풀민트", "bml", "beautifulmint"],
  ["부산국제록", "birs", "busanrock"],
  ["사운드베리", "soundberry"],
  ["자라섬", "jarasum"],
  ["패치룸", "patchroom"],
  ["잔다리", "잔디리", "zandari"], // "잔디리"는 흔한 오표기 — 같은 잔다리페스타로 병합
];

export function areSimilarTitles(a: string, b: string): boolean {
  const na = normalizeConcertTitle(a);
  const nb = normalizeConcertTitle(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return true;

  // 회차/연도 변동 토큰을 제거한 핵심 제목으로 한 번 더 비교 —
  // "제23회 자라섬재즈페스티벌" vs "2026 자라섬재즈페스티벌" 같은 중복을 잡습니다.
  const ca = festivalTitleCore(a);
  const cb = festivalTitleCore(b);
  if (ca && cb) {
    if (ca === cb) return true;
    if (ca.length >= 4 && cb.length >= 4 && (ca.includes(cb) || cb.includes(ca))) return true;
  }

  for (const group of FESTIVAL_SYNONYM_GROUPS) {
    if (group.some(k => na.includes(k)) && group.some(k => nb.includes(k))) {
      return true;
    }
  }

  return false;
}

// 제목 글자 2-gram 겹침 비율(Dice, 0~1). 연도·회차 토큰은 뺀 핵심 제목으로 비교.
// 같은 날·같은 공연장 후보에만 쓰는 느슨한 비교입니다(isSameConcert 참고).
export function titleBigramSimilarity(a: string, b: string): number {
  const grams = (s: string) => {
    const n = festivalTitleCore(s);
    const out: string[] = [];
    for (let i = 0; i < n.length - 1; i++) out.push(n.slice(i, i + 2));
    return out;
  };
  const ga = grams(a);
  const pool = grams(b);
  const total = ga.length + pool.length;
  if (!ga.length || !pool.length) return 0;
  let hit = 0;
  for (const g of ga) {
    const k = pool.indexOf(g);
    if (k >= 0) {
      hit++;
      pool.splice(k, 1);
    }
  }
  return (2 * hit) / total;
}

export function hasKorean(value?: string): boolean {
  return /[가-힣]/.test(value || "");
}

// ─── 아티스트 라인업 비교 ───

export function splitArtists(value?: string): string[] {
  if (!value) return [];
  return value
    .split(/[,/|·]+/)
    .map((a) => a.trim())
    .filter((a) => a.length > 0);
}

function normalizeArtistKey(name: string): string {
  return name.toLowerCase().replace(/[\s\-_.,!?'"()\[\]]/g, "");
}

// 두 라인업의 공통 아티스트 수.
export function lineupCommonCount(a?: string, b?: string): number {
  const listA = splitArtists(a).map(normalizeArtistKey).filter(Boolean);
  const listB = splitArtists(b).map(normalizeArtistKey).filter(Boolean);
  if (listA.length === 0 || listB.length === 0) return 0;
  const setB = new Set(listB);
  return listA.filter((k) => setB.has(k)).length;
}

// 두 라인업의 겹침 비율 (작은 쪽 기준). 0~1.
export function lineupOverlapRatio(a?: string, b?: string): number {
  const listA = splitArtists(a).map(normalizeArtistKey).filter(Boolean);
  const listB = splitArtists(b).map(normalizeArtistKey).filter(Boolean);
  if (listA.length === 0 || listB.length === 0) return 0;
  const common = lineupCommonCount(a, b);
  return common / Math.min(listA.length, listB.length);
}

export function normalizeVenueKey(value?: string): string {
  // 별칭 매핑(lib/venues)을 거쳐 같은 공연장이면 같은 키가 나오도록
  const grouped = venueGroupKey(value);
  return grouped || normalizeConcertTitle(value || "");
}

// 여러 공연장을 "A / B"로 합쳐 표기한 경우까지 토큰 단위로 비교 —
// 하나라도 같은 공연장이면 호환으로 봅니다. ("KINtex Hall 6"을 공유하는
// "KINEX / KINTEX HALL 6" vs "KINtex Hall 7-8 / KINtex / KINTEK / KINtex Hall 6")
export function venuesShareToken(a?: string, b?: string): boolean {
  const tokens = (v?: string) =>
    String(v || "").split(/\s*\/\s*/).map((t) => normalizeVenueKey(t)).filter(Boolean);
  const setB = new Set(tokens(b));
  return tokens(a).some((t) => setB.has(t));
}

// 공연장 느슨한 일치 — 토큰 일치 외에 표기 차이("Hukez (후케즈)" / "후케즈" / "문래동 후케즈")를
// 포함 관계(짧은 쪽 3글자 이상)로 허용합니다. 같은 날짜 조건과 함께만 쓰세요.
export function venuesLooselyMatch(a?: string, b?: string): boolean {
  if (venuesShareToken(a, b)) return true;
  const ka = normalizeVenueKey(a);
  const kb = normalizeVenueKey(b);
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  return short.length >= 3 && long.includes(short);
}

// ─── 날짜 범위 ───

export function getDateRange(ev: Pick<ConcertRecord, "date" | "endDate">): { start: string; end: string } {
  const start = normalizeDateString(ev.date);
  const endRaw = normalizeDateString(ev.endDate);
  const end = endRaw && endRaw >= start ? endRaw : start;
  return { start, end };
}

// 페스티벌로 볼 만한 신호 — 날짜 간격 병합(비겹침 범위 확장)을 이 경우에만 허용해,
// 같은 장소에서 며칠 간격으로 열리는 "쇼케이스/정기공연 밤"이 하나로 잘못 합쳐지는 걸 막습니다.
export function looksLikeFestival(ev: Pick<ConcertRecord, "title" | "date" | "endDate" | "dayLineups">): boolean {
  if (/페스티벌|페스타|festival|\bfest\b|뮤직페|락페/i.test(ev.title || "")) return true;
  const r = getDateRange(ev);
  if (r.start && r.end > r.start) return true; // 멀티데이 기간을 자체 보유
  if ((ev.dayLineups || []).length > 0) return true; // 날짜별 라인업 보유
  return false;
}

export function dateRangesOverlap(a: Pick<ConcertRecord, "date" | "endDate">, b: Pick<ConcertRecord, "date" | "endDate">): boolean {
  const ra = getDateRange(a);
  const rb = getDateRange(b);
  if (!ra.start || !rb.start) return false;
  return ra.start <= rb.end && rb.start <= ra.end;
}

// 두 날짜 범위 사이의 간격(일 수). 겹치면 0, 날짜 정보가 없으면 Infinity.
// 멀티데이 페스티벌이 "9/5", "9/6"처럼 날짜별로 따로 수집된 경우를 잡기 위해 사용합니다.
export function dateRangeGapDays(
  a: Pick<ConcertRecord, "date" | "endDate">,
  b: Pick<ConcertRecord, "date" | "endDate">
): number {
  const ra = getDateRange(a);
  const rb = getDateRange(b);
  if (!ra.start || !rb.start) return Number.POSITIVE_INFINITY;
  if (ra.start <= rb.end && rb.start <= ra.end) return 0;
  const [earlierEnd, laterStart] = ra.end < rb.start ? [ra.end, rb.start] : [rb.end, ra.start];
  const ms = new Date(`${laterStart}T00:00:00`).getTime() - new Date(`${earlierEnd}T00:00:00`).getTime();
  return Math.round(ms / 86_400_000);
}

// ─── 같은 공연 판정 ───
//
// 날짜가 겹치는 두 레코드가 아래 중 하나를 만족하면 같은 공연으로 봅니다:
//  a) 제목이 유사하고 장소가 충돌하지 않음 (한쪽이 비어 있어도 허용)
//  b) 장소가 동일(비어 있지 않음)하고 라인업이 절반 이상 겹침
//  c) 라인업이 70% 이상 겹침 (양쪽 모두 2팀 이상) — 제목을 다르게 뽑아온 같은 공연 케이스
// 시작 시각이 크게 다른가(90분↑). 입장·시작 시각 차이(보통 1시간 이내)는 같은 공연으로 둡니다.
function startTimesConflict(a?: string, b?: string): boolean {
  const toMin = (t?: string) => {
    const m = String(t || "").match(/(\d{1,2}):(\d{2})/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const ma = toMin(a);
  const mb = toMin(b);
  return ma !== null && mb !== null && Math.abs(ma - mb) >= 90;
}

export function isSameConcert(a: ConcertRecord, b: ConcertRecord): boolean {
  // 페스티벌이 아닌 공연이 시작 시각이 크게 다르면(낮공/밤공, 같은 공연장의 다른 행사) 다른 공연.
  // 페스티벌은 시간대별 무대가 많아 시각이 달라도 같은 행사일 수 있어 제외합니다.
  if (startTimesConflict(a.time, b.time) && !looksLikeFestival(a) && !looksLikeFestival(b)) return false;

  const venueA = normalizeVenueKey(a.venueName);
  const venueB = normalizeVenueKey(b.venueName);
  const venueEqual = !!venueA && venueA === venueB;
  // 장소 호환: 한쪽이 비었거나, 같거나, 접두 관계("...Park" vs "...Park, Incheon")
  const venueCompatible =
    !venueA || !venueB || venueA === venueB ||
    venueA.startsWith(venueB) || venueB.startsWith(venueA);

  const sameTitle = areSimilarTitles(a.title || "", b.title || "");
  const overlap = dateRangesOverlap(a, b);

  // 제목이 충분히 유사하면 같은 공연으로 봅니다.
  //  - 날짜가 겹치면(같은/멀티데이 공연) 동일 행사. 장소가 달라도(라이브클럽데이처럼
  //    한 행사가 여러 공연장에서 동시 진행 / 아티스트·기획사 계정 vs 공연장 계정) 묶습니다.
  //  - 날짜가 겹치지 않아도, 장소가 호환되고 날짜가 인접(±3일)하면 멀티데이 페스티벌이
  //    "9/5", "9/6"처럼 날짜별로 따로 수집된 경우로 보고 하나의 기간으로 병합합니다.
  //    단, 같은 장소에서 며칠 간격으로 열리는 "쇼케이스 밤"(제비다방처럼 매번 다른
  //    단일 아티스트, 같은 제목)이 오병합되지 않도록 — 비겹침 범위 병합은 '페스티벌 신호'
  //    또는 '라인업 공유(1팀 이상)'가 있을 때만 허용합니다.
  if (sameTitle && overlap) return true;
  if (sameTitle && venueCompatible && dateRangeGapDays(a, b) <= 3) {
    const festivalSignal = looksLikeFestival(a) || looksLikeFestival(b);
    const lineupShared = lineupCommonCount(a.artistNames, b.artistNames) >= 1;
    if (festivalSignal || lineupShared) return true;
  }

  // 같은 공연장 + 완전히 동일한 멀티데이 기간이면 같은 페스티벌로 봅니다.
  //  - 제목이 약어↔풀네임("CDF2026-2027" vs "COUNTDOWN FANTASY 2026-2027")이거나
  //    한/영("2026 Hero Rock Festival" vs "2026 히어로 락 페스티벌")이라 제목이 안 묶이고,
  //    한쪽 라인업이 비어 있어 라인업 겹침으로도 못 묶는 케이스를 잡습니다.
  //  - 같은 장소에서 같은 3일을 통째로 쓰는 서로 다른 페스티벌은 사실상 없으므로 안전합니다.
  const ra = getDateRange(a);
  const rb = getDateRange(b);
  const identicalMultiDayRange =
    !!ra.start && ra.start === rb.start && ra.end === rb.end && ra.end > ra.start;
  if (identicalMultiDayRange && venuesShareToken(a.venueName, b.venueName)) return true;

  // 같은 시작일 + 같은 공연장인데 제목 표기만 다른 경우("세진 앨범 발매 기념 단독 콘서트 'Episode'" vs "세진 Episode",
  // "GALAXY EXPRESS 20TH ANNIVERSARY LIVE" vs "갤럭시 익스프레스 결성 20주년 기념 단독공연").
  // 한 공연장에서 같은 날 다른 공연도 열리므로(클럽 FF 등) 제목이 꽤 비슷하거나(2-gram 40%↑)
  // 출연진이 1팀 이상 겹칠 때만 같은 공연으로 봅니다. 실데이터 16쌍 중 이 기준으로 5쌍(전부 실제 중복)만 묶임.
  if (
    !!ra.start && ra.start === rb.start && venuesLooselyMatch(a.venueName, b.venueName) &&
    (titleBigramSimilarity(a.title || "", b.title || "") >= 0.4 || lineupCommonCount(a.artistNames, b.artistNames) >= 1)
  ) return true;

  // 아래 라인업 기반 판정은 날짜가 실제로 겹칠 때만 적용합니다.
  if (!overlap) return false;

  const lineupOverlap = lineupOverlapRatio(a.artistNames, b.artistNames);
  const lineupCommon = lineupCommonCount(a.artistNames, b.artistNames);
  // 같은 장소 + 라인업 겹침. 단, 2팀짜리 라인업에서 보조 출연자 1명만 겹쳐도 0.5가
  // 나오므로(헤드라이너가 다른 "서재페 앳 더 씨어터 - 킹스 오브 컨비니언스" vs
  // "- 크리스토퍼" 같은 별개 공연이 오병합됨), 공통 2팀 이상 또는 완전 일치일 때만 인정.
  if (venueEqual && lineupOverlap >= 0.5 && (lineupCommon >= 2 || lineupOverlap >= 1)) return true;

  const countA = splitArtists(a.artistNames).length;
  const countB = splitArtists(b.artistNames).length;
  if (lineupOverlap >= 0.7 && countA >= 2 && countB >= 2 && venueCompatible) return true;

  return false;
}

// 최소 수집 기준: 제목 + 날짜. 이보다 정보가 적으면 아예 수집하지 않습니다.
export function hasMinimumEventInfo(p: { title?: string; date?: string }): boolean {
  return !!(p.title && p.title.trim()) && !!normalizeDateString(p.date);
}

// ─── 병합 ───

// 한국어 표기 우선, 둘 다 같은 언어면 더 길고 구체적인 쪽 선택
export function preferKoreanText(a?: string, b?: string): string {
  const ta = (a || "").trim();
  const tb = (b || "").trim();
  if (!ta) return tb;
  if (!tb) return ta;
  if (hasKorean(ta) && !hasKorean(tb)) return ta;
  if (hasKorean(tb) && !hasKorean(ta)) return tb;
  return tb.length > ta.length ? tb : ta;
}

function pickNonEmpty(a?: string, b?: string): string {
  return (a || "").trim() || (b || "").trim();
}

// 라인업 합집합 (기존 순서 유지, 대소문자/공백 무시 중복 제거)
export function mergeArtistNames(a?: string, b?: string): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const artist of [...splitArtists(a), ...splitArtists(b)]) {
    const key = normalizeArtistKey(artist);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(artist);
  }
  return merged.join(", ");
}

// 공연장 병합 — 같은 행사가 여러 공연장에서 열리면 "A / B"로 합칩니다 (별칭 기준 중복 제거).
export function mergeVenueNames(a?: string, b?: string): string {
  const split = (v?: string) =>
    String(v || "")
      .split(/\s*\/\s*/)
      .map((s) => s.trim())
      .filter(Boolean);

  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of [...split(a), ...split(b)]) {
    const key = normalizeVenueKey(v);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(v);
  }
  return out.join(" / ");
}

// 날짜별 라인업 병합: 같은 날짜는 아티스트 합집합
export function mergeDayLineups(a?: DayLineup[], b?: DayLineup[]): DayLineup[] {
  const byDate = new Map<string, string>();

  for (const day of [...(a || []), ...(b || [])]) {
    const dateKey = normalizeDateString(day?.date);
    const artists = (day?.artists || "").trim();
    if (!dateKey || !artists) continue;
    const existing = byDate.get(dateKey);
    byDate.set(dateKey, existing ? mergeArtistNames(existing, artists) : artists);
  }

  return Array.from(byDate.entries())
    .sort(([d1], [d2]) => (d1 < d2 ? -1 : 1))
    .map(([date, artists]) => ({ date, artists }));
}

// 두 레코드를 하나로 병합한 필드 값을 반환합니다 (id 제외).
// 페스티벌 라인업 추가 공지처럼 기존 공연에 새 정보가 들어오면 누적됩니다.
//
// opts.incomingIsOfficial: 들어온 정보가 "페스티벌 공식 계정" 출처일 때 true.
//   → 공식 포스터를 우선 채택하고 posterLocked로 잠가, 이후 밴드 공지 글이
//     공식 포스터를 덮어쓰지 못하게 합니다. (원유니버스=크라잉넛 포스터 문제 방지)
export function mergeConcerts(
  existing: ConcertRecord,
  incoming: ConcertRecord,
  opts: { incomingIsOfficial?: boolean } = {}
): Omit<ConcertRecord, "id"> {
  const rangeA = getDateRange(existing);
  const rangeB = getDateRange(incoming);

  const start = [rangeA.start, rangeB.start].filter(Boolean).sort()[0] || "";
  const end = [rangeA.end, rangeB.end].filter(Boolean).sort().reverse()[0] || "";

  const dayLineups = mergeDayLineups(existing.dayLineups, incoming.dayLineups);

  // 전체 라인업 = 양쪽 artistNames + 날짜별 라인업의 합집합
  let artistNames = mergeArtistNames(existing.artistNames, incoming.artistNames);
  for (const day of dayLineups) {
    artistNames = mergeArtistNames(artistNames, day.artists);
  }

  const priceA = (existing.price || "").trim();
  const priceB = (incoming.price || "").trim();

  // 포스터 선택 정책 (우선순위 순):
  //  1) 기존 포스터가 잠겨 있으면(최초 공식 포스터 또는 관리자 지정) 무엇도 덮지 못함 — 유지.
  //     ★ 공식 계정이라도 못 덮습니다. 페스티벌 공식 계정은 메인 포스터 외에도
  //       아티스트 공개 카드/티켓 안내 이미지를 계속 올리는데, 이전엔 그 최신 이미지가
  //       메인 포스터를 갈아치웠음(펜타포트 등 반복 발생). 잠금은 이제 진짜 잠금입니다.
  //  2) 잠기지 않았고 공식 계정 출처면 그 포스터를 채택 + 잠금 (최초 1회).
  //  3) 그 외: 새 정보의 라인업이 더 풍부하면 교체, 아니면 기존 유지.
  const lineupScore = (r: ConcertRecord) =>
    (r.dayLineups?.length || 0) * 3 + splitArtists(r.artistNames).length;

  let posterUrl: string;
  let posterLocked = !!existing.posterLocked;
  if (existing.posterLocked && existing.posterUrl) {
    posterUrl = existing.posterUrl; // 잠금 = 진짜 잠금 (공식 포함 자동 교체 금지)
    posterLocked = true;
  } else if (opts.incomingIsOfficial && incoming.posterUrl) {
    posterUrl = incoming.posterUrl;
    posterLocked = true;
  } else {
    posterUrl =
      incoming.posterUrl && lineupScore(incoming) > lineupScore(existing)
        ? incoming.posterUrl
        : pickNonEmpty(existing.posterUrl, incoming.posterUrl);
  }

  return {
    title: preferKoreanText(existing.title, incoming.title),
    date: start,
    endDate: end && end !== start ? end : "",
    time: pickNonEmpty(existing.time, incoming.time),
    // 여러 공연장에서 열리는 행사는 공연장을 합쳐 표기 (라이브클럽데이 등)
    venueName: mergeVenueNames(existing.venueName, incoming.venueName),
    artistNames,
    sourceUrl: pickNonEmpty(existing.sourceUrl, incoming.sourceUrl),
    instagramUrl: pickNonEmpty(incoming.instagramUrl, existing.instagramUrl),
    price: priceB.length > priceA.length ? priceB : priceA,
    posterUrl,
    ...(posterLocked ? { posterLocked: true } : {}),
    timetableImageUrl: pickNonEmpty(existing.timetableImageUrl, incoming.timetableImageUrl),
    ticketOpenAt: pickNonEmpty(existing.ticketOpenAt, incoming.ticketOpenAt),
    dayLineups,
  };
}
