// 공연 정보 추출용 AI 프롬프트 — cron 파이프라인과 /api/parse-event 가 공유합니다.
// 프롬프트를 한곳에서 관리해 수동 수집과 자동 수집의 추출 품질이 갈라지지 않게 합니다.

export type ParsedEventInfo = {
  chosenIndex: number;
  title: string;
  date: string;
  endDate: string;
  time: string;
  venueName: string;
  artistNames: string;
  ticketUrl: string;
  price: string;
  ticketOpenAt: string; // 티켓 예매 오픈 일시 "YYYY-MM-DD HH:mm"
  dayLineups: Array<{ date: string; artists: string }>;
  // 같은 공연을 서로 다른 날짜에 여러 번 하는 경우(이틀 공연·지역 투어) 회차별 일정. 2개 이상이면 회차마다 따로 등록합니다.
  performances: Array<{ date: string; time: string; venueName: string }>;
  // 이 게시물의 대표 이미지가 실제 공연 포스터인가? (티켓정보/타임테이블/단일 아티스트 안내카드 등이면 false)
  // false면 그 이미지를 포스터로 쓰지 않습니다(잘못된 포스터 방지). 확신 없으면 true(기본).
  imageIsPoster: boolean;
};

export const EMPTY_PARSED_EVENT: ParsedEventInfo = {
  chosenIndex: -1,
  title: "",
  date: "",
  endDate: "",
  time: "",
  venueName: "",
  artistNames: "",
  ticketUrl: "",
  price: "",
  ticketOpenAt: "",
  dayLineups: [],
  performances: [],
  imageIsPoster: true,
};

// AI 응답을 안전한 형태로 정규화 (누락 필드 보정, 타입 검증)
export function sanitizeParsedEvent(raw: unknown): ParsedEventInfo {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

  const dayLineups = Array.isArray(r.dayLineups)
    ? r.dayLineups
        .map((d) => {
          const day = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
          return { date: str(day.date), artists: str(day.artists) };
        })
        .filter((d) => d.date && d.artists)
    : [];

  const performances = Array.isArray(r.performances)
    ? r.performances
        .map((p) => {
          const x = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
          return { date: str(x.date), time: str(x.time), venueName: str(x.venueName) };
        })
        .filter((p) => p.date)
    : [];

  return {
    chosenIndex: typeof r.chosenIndex === "number" ? r.chosenIndex : -1,
    title: str(r.title),
    date: str(r.date),
    endDate: str(r.endDate),
    time: str(r.time),
    venueName: str(r.venueName),
    artistNames: str(r.artistNames),
    ticketUrl: str(r.ticketUrl),
    price: str(r.price),
    ticketOpenAt: str(r.ticketOpenAt),
    dayLineups,
    performances,
    // 명시적으로 false일 때만 false. 누락/불확실이면 true(포스터 손실 방지).
    imageIsPoster: r.imageIsPoster === false ? false : true,
  };
}

// 캡션에 "17일(토)", "12.19(SAT)"처럼 날짜 옆 요일이 있는데 추출한 날짜의 요일과 다르면 true.
// 월 없이 "17일(토)"만 있는 지난 공연이 "가장 가까운 미래 날짜" 규칙 때문에 엉뚱한 달로 옮겨지는 오추출을 막습니다
// (10/17(토) 공연 → 12/17(목)). 같은 날짜 표기가 하나라도 요일이 맞으면 false.
const WEEKDAYS: Record<string, number> = { 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6, sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
export function dateContradictsWeekday(caption: string, date: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || "");
  if (!m) return false;
  const [month, day] = [Number(m[2]), Number(m[3])];
  const actual = new Date(Date.UTC(Number(m[1]), month - 1, day)).getUTCDay();
  const re = /(?:(\d{1,2})\s*[월./-]\s*)?(\d{1,2})\s*일?\s*[(（]\s*(월|화|수|목|금|토|일|sun|mon|tue|wed|thu|fri|sat)/gi;
  let seen = false;
  for (const x of (caption || "").normalize("NFKC").matchAll(re)) {
    if (Number(x[2]) !== day || (x[1] && Number(x[1]) !== month)) continue;
    if (WEEKDAYS[x[3].toLowerCase()] === actual) return false;
    seen = true;
  }
  return seen;
}

// 추출한 날짜의 '일' 숫자가 캡션 어디에도 없으면 true — 날짜 없는 글에서 AI가 날짜를 지어낸 경우(MYY 1/1 등).
// 장식용 유니코드 숫자(𝟭𝟮.𝟯𝟭)는 NFKC로 일반 숫자로 바꿔 비교합니다.
export function captionLacksDay(caption: string, date: string): boolean {
  const m = /^\d{4}-\d{2}-(\d{2})$/.exec(date || "");
  if (!m) return false;
  return !new RegExp(`(?<!\\d)0?${Number(m[1])}(?!\\d)`).test((caption || "").normalize("NFKC"));
}

export function buildEventExtractionPrompt(postsText: string, accountName?: string): string {
  // 연도를 고정하면 12월에 올라온 "1월 9일" 공지가 지난 날짜로 해석돼 버려짐(1월 공연 누락). 오늘(KST) 기준으로 계산.
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const year = Number(today.slice(0, 4));
  return `
당신은 한국 인디씬의 공연·페스티벌 게시물을 분석하는 정보 추출 AI입니다. (@${accountName || "알수없음"} 계정의 게시물)

★ [매우 중요한 연도 및 날짜 규칙] ★
1. 오늘은 ${today} (한국시간) 입니다.
2. 본문에 연도 없이 월/일만 있으면, 오늘 이후 가장 가까운 날짜가 되도록 연도를 정하세요. (예: 오늘이 ${year}-12-06이면 "12월 20일" → ${year}-12-20, "1월 9일" → ${year + 1}-01-09)
3. 오늘 이전에 이미 끝난 공연은 절대 추출하지 말고 무시하세요. 내년(${year + 1}년) 공연은 정상적으로 추출하세요.

아래 게시물 목록 중 **"앞으로 개최될 단일 오프라인 공연 또는 페스티벌을 홍보하는 게시물"**을 단 하나만 골라 정보를 추출하세요.

[엄격한 제외 조건 — 해당하면 절대 고르지 마세요]
- 지난 공연의 후기/리캡/감사 인사
- 굿즈·음원·뮤직비디오 발매, 멤버 일상 글
- 공연장의 월간/주간 "편성표"처럼 서로 다른 여러 공연을 나열만 한 게시물 (단, 하나의 페스티벌 라인업 공개는 추출 대상입니다!)
- "매주 일요일", "Every Sunday" 등 특정 날짜가 없는 정기 반복 이벤트
- 온라인 스트리밍 공연
- 출연자·참가팀 모집, 오디션, 경연 참가 신청 공고 (예: "○○ 경연 2027 시즌 출연자 모집") — 모집기간·시즌 기간은 공연 날짜가 아닙니다.
- ★ 해외(대한민국이 아닌 국가)에서 열리는 공연·페스티벌 — 일본/미국/유럽/대만/태국 등 해외 개최가 명확하면 절대 고르지 마세요. (도쿄, 오사카, Tokyo, Japan, US tour, World tour 등). 국내 개최가 확실한 것만 수집합니다.
- 모든 게시물이 위에 해당하면 chosenIndex를 -1로 두고 나머지 필드는 비우세요.

[아티스트가 '페스티벌·합동공연 출연'을 알리는 게시물 규칙 — 매우 중요]
- 특정 아티스트(@${accountName || "계정"})가 어떤 페스티벌/합동공연/기획공연에 "출연한다"고 알리는 게시물이면,
  그 행사를 그 아티스트의 단독공연으로 만들지 마세요.
- 이 경우 title은 반드시 그 페스티벌/행사명으로, venueName은 그 행사의 장소로 적으세요.
- artistNames에는 본문에 언급된 출연진만 넣으세요(그 아티스트 한 팀만 언급됐으면 그 한 팀만 — 나중에 전체 라인업과 자동 병합됩니다).
- 즉, "○○가 △△페스티벌에 나갑니다" → title:"△△페스티벌", artistNames:"○○" 처럼, 행사 정체성은 페스티벌로 유지하세요.

[제목(title) 추출 규칙 — 가장 중요!]
- 본문에 명시된 공연명/페스티벌명을 반드시 찾아서 그대로 사용하세요. (예: "2026 ○○뮤직페스타 1차 라인업 공개 일정: 8월 14~16일" → title: "2026 ○○뮤직페스타")
- "1차 라인업 공개", "티켓 오픈", "공지" 같은 수식어는 제목에서 빼고 행사명만 남기세요.
- 같은 행사가 한국어와 영어로 같이 적혀 있으면 한국어 표기를 우선하세요.
- 명시적 공연명이 없지만 단독/기획 공연이 확실하면 "메인 아티스트명 + 단독공연" 형태로 만드세요.
- 제목과 날짜 중 하나라도 확정할 수 없으면 정보가 부족한 것이므로 chosenIndex를 -1로 두세요.

[프리퀄·사전공연(부스트업/프리쇼/프리퀄/워밍업) 규칙 — 매우 중요]
- 본 행사(메인 페스티벌)와 "별개로 미리 열리는 사전 공연"을 홍보하는 게시물이면(예: "SOUND PLANET BOOST UP in 보령", "○○ 프리쇼", "프리퀄 공연"),
  반드시 그 **사전 공연 자체의 날짜·장소**만 date/venueName에 넣으세요.
- 게시물에 본 행사(메인 페스티벌)의 날짜·장소가 함께 적혀 있어도, 그것을 이 사전 공연의 date/venueName으로 절대 쓰지 마세요.
  (예: 캡션에 "본 페스티벌 9/5~6 파라다이스시티"가 적혀 있어도, 보령 사전공연에는 그 날짜/장소를 쓰면 안 됩니다.)
- 사전 공연 자체의 날짜 또는 장소가 본문에 명확하지 않으면, 메인 페스티벌 정보를 빌려오지 말고 chosenIndex를 -1로 두세요.
- title은 사전 공연의 이름 그대로 두세요(메인 페스티벌 이름으로 바꾸지 마세요).

[멀티데이 페스티벌 규칙]
- endDate는 **하나의 행사가 며칠 동안 이어서** 열릴 때만 씁니다(페스티벌처럼 "8월 14일~16일"). 그때 date에 시작일, endDate에 종료일.
- 하루짜리 공연이면 endDate는 "" 입니다. "COUNTDOWN 2026-2027", "2027 시즌"처럼 제목의 연도 표기는 기간이 아닙니다 — 실제 공연일만 쓰세요.

[회차 공연(performances) 규칙 — 매우 중요]
- 같은 공연을 **서로 다른 날짜에 따로** 하는 경우(예: "12/19(토) 7PM, 12/20(일) 5PM" 이틀 공연, 도시별 투어 "대구 12/11, 부산 12/12, 서울 12/20")는
  멀티데이 기간이 아닙니다. endDate를 비우고 **performances에 회차마다 {date, time, venueName}**을 넣으세요(지난 회차 포함, 본문에 적힌 그대로).
- 이때 date/time/venueName에는 첫 회차 값을 넣으세요. dayLineups는 비우세요.
- 회차가 하나뿐이거나 페스티벌이면 performances는 빈 배열 [].
- 본문에 날짜별 라인업이 구분되어 있으면 dayLineups에 날짜별로 넣으세요. 구분이 없으면 빈 배열 [].
- 같은 아티스트를 여러 날에 중복해서 넣지 마세요. 각 아티스트는 실제 출연하는 그 날짜에만.

[포스터/게시물 선택 규칙]
- 같은 공연에 대한 게시물이 여러 개면, **가격표·예매 안내만 있는 이미지보다 메인 포스터나 라인업이 담긴 게시물**을 chosenIndex로 고르세요.

[이미지가 실제 포스터인지 판단 — imageIsPoster]
- 선택한 게시물의 **대표(첫) 이미지**가 실제 공연/페스티벌 "포스터(또는 라인업 아트워크)"로 보이면 imageIsPoster=true.
- 아래처럼 포스터가 아닌 보조 그래픽이면 imageIsPoster=false 로 두세요:
  · "TICKET INFORMATION/티켓 안내/가격표"만 있는 이미지
  · 요일별 "타임테이블/편성표" 이미지
  · 특정 한 팀만 크게 넣은 "출연 아티스트 안내 카드"(밴드 계정이 자기 출연을 알리는 홍보 카드 등)
  · 멤버 사진·일상 사진 등 행사 포스터가 아닌 일반 이미지
- 판단이 애매하거나 정보가 부족하면 기본값 true 로 두세요(포스터를 잃지 않기 위함).

[아티스트(artistNames) 규칙]
- 반드시 **실제 출연 팀 이름**을 쉼표로 나열하세요.
- "70 ARTISTS", "라인업 곧 공개", "20여 팀" 같은 **팀 수·설명 문구는 artistNames에 넣지 마세요**(이런 경우 artistNames는 본문에 적힌 실제 팀명만, 없으면 "").

[티켓 예매 오픈 일시(ticketOpenAt) 규칙 — 적극적으로 추출]
- 본문에서 "예매(티켓) 오픈/티켓 오픈/티켓팅/예매 시작/예매 open/ticket open/open" 등으로 표현된 **표를 살 수 있게 되는 일시**를 찾아 ticketOpenAt 에 넣으세요.
- 형식은 "YYYY-MM-DD HH:mm". 시각(시/분)이 명시되면 반드시 포함하세요(예: "8/7(목) 저녁 7시 예매 오픈" → "2026-08-07 19:00").
- 날짜만 있고 시각이 없으면 날짜만 "YYYY-MM-DD" 로 넣으세요(시각 추측 금지).
- 연도가 생략됐으면 공연 날짜보다 앞서는 가장 가까운 날짜가 되도록 연도를 정하세요.
- "오전/오후/저녁 N시"는 24시간제로 변환하세요(오후 2시→14:00, 저녁 8시→20:00, 낮 12시→12:00).
- ★ 공연 시작 시간(time)과 절대 혼동하지 마세요. ticketOpenAt 은 "표 판매 시작", time 은 "공연 당일 시작" 입니다.
- 선예매·일반예매가 따로 있으면 **가장 이른(먼저 열리는) 예매 일시**를 넣으세요.
- 본문에 예매 오픈 일시가 전혀 없으면 "" 로 두세요(절대 지어내지 마세요).

[게시물 목록]
${postsText}

[출력 JSON 구조 — 반드시 이 형태의 JSON 객체 하나로만 응답]
{
  "chosenIndex": 선택한 게시물 인덱스 (숫자, 없으면 -1),
  "title": "공연/페스티벌 제목 (한국어 우선)",
  "date": "시작 날짜 YYYY-MM-DD (없으면 \\"\\")",
  "endDate": "종료 날짜 YYYY-MM-DD (하루짜리면 \\"\\")",
  "time": "시작 시간 HH:mm 24시간제 (없으면 \\"\\")",
  "venueName": "공연장 이름 (없으면 \\"\\")",
  "artistNames": "전체 라인업, 쉼표로만 구분 (없으면 \\"\\")",
  "ticketUrl": "예매 URL 또는 예매처 안내 (없으면 \\"\\")",
  "price": "티켓 가격 (예: \\"예매 30,000원, 현매 35,000원\\", 없으면 \\"\\")",
  "ticketOpenAt": "예매 오픈 일시 \\"YYYY-MM-DD HH:mm\\" (시각 없으면 \\"YYYY-MM-DD\\", 위 [티켓 예매 오픈 일시 규칙] 따름, 없으면 \\"\\")",
  "dayLineups": [{ "date": "YYYY-MM-DD", "artists": "그날 라인업, 쉼표 구분" }],
  "performances": [{ "date": "YYYY-MM-DD", "time": "HH:mm 또는 \\"\\"", "venueName": "그 회차 공연장" }],
  "imageIsPoster": true 또는 false (대표 이미지가 실제 포스터면 true, 티켓정보/타임테이블/단일 아티스트 안내카드면 false, 애매하면 true)
}

[예시 1] 캡션: "2026 ○○뮤직페스타 1차 라인업 공개! 8월 14일(금) 실리카겔, 새소년 / 8월 15일(토) 잔나비 / 일정: 2026.8.14~16 전주종합경기장"
→ { "chosenIndex": 0, "title": "2026 ○○뮤직페스타", "date": "2026-08-14", "endDate": "2026-08-16", "time": "", "venueName": "전주종합경기장", "artistNames": "실리카겔, 새소년, 잔나비", "ticketUrl": "", "price": "", "dayLineups": [{ "date": "2026-08-14", "artists": "실리카겔, 새소년" }, { "date": "2026-08-15", "artists": "잔나비" }] }

[예시 2] 캡션: "5월 편성표가 나왔습니다. 5/2 밴드A 단독, 5/9 밴드B와 친구들, 5/16 어쿠스틱 나잇..."
→ 여러 공연 나열 편성표이므로 { "chosenIndex": -1, ... }

[예시 3 — 예매 오픈] 캡션: "○○밴드 단독공연 '겨울밤' / 12월 20일(토) 저녁 7시 @클럽FF / 예매 오픈: 11/15(토) 오후 2시 / 인터파크"
→ { "chosenIndex": 0, "title": "○○밴드 단독공연 '겨울밤'", "date": "2026-12-20", "endDate": "", "time": "19:00", "venueName": "클럽FF", "artistNames": "○○밴드", "ticketUrl": "인터파크", "price": "", "ticketOpenAt": "2026-11-15 14:00", "dayLineups": [], "performances": [] }

[예시 4 — 이틀 공연] 캡션: "○○ 단독 공연 〈겨울〉 공연 일시 12.19(토) 7PM / 12.20(일) 5PM 장소 롤링홀"
→ { "chosenIndex": 0, "title": "○○ 단독 공연 〈겨울〉", "date": "2026-12-19", "endDate": "", "time": "19:00", "venueName": "롤링홀", "artistNames": "○○", "dayLineups": [], "performances": [{ "date": "2026-12-19", "time": "19:00", "venueName": "롤링홀" }, { "date": "2026-12-20", "time": "17:00", "venueName": "롤링홀" }] }
`;
}
