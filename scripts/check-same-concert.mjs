// isSameConcert 같은 날·같은 공연장 규칙 점검. 실행: node scripts/check-same-concert.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const jiti = require("jiti")(import.meta.url);
const { isSameConcert } = jiti("../lib/event-merge.ts");

const ev = (title, artistNames = "", venueName = "롤링홀", date = "2026-12-20") => ({ title, artistNames, venueName, date });

// 같은 공연 — 제목 표기만 다름
assert.ok(isSameConcert(ev("세진 앨범 발매 기념 단독 콘서트 'Episode'", "세진"), ev("세진 Episode")));
assert.ok(isSameConcert(
  ev("GALAXY EXPRESS 20TH ANNIVERSARY LIVE", "GALAXY EXPRESS, 오이스터즈"),
  ev("갤럭시 익스프레스 결성 20주년 기념 단독공연", "갤럭시 익스프레스, 오이스터즈"),
));
// 공연장 표기만 다름("Hukez (후케즈)" vs "후케즈") + 출연진 겹침
assert.ok(isSameConcert(
  ev("뷰렛", "소소욘, 뷰렛, 세이트", "Hukez (후케즈)", "2026-12-12"),
  ev("소소욘의 걸스 나잇", "뷰렛, 소소욘", "후케즈", "2026-12-12"),
));

// 다른 공연 — 같은 날·같은 공연장이어도 제목·출연진이 다르면 합치지 않음
assert.ok(!isSameConcert(ev("Get Away", "아벨, 일루반"), ev("EMO NIGHT", "Lenny, Jay")));
// 날짜가 다르면 합치지 않음
assert.ok(!isSameConcert(ev("세진 Episode", "세진"), ev("세진 Episode", "세진", "롤링홀", "2026-12-27")));

// 시작 시각이 90분 이상 다르면 다른 공연(낮공/밤공) — 단 페스티벌은 예외
const at = (title, time, extra = {}) => ({ ...ev(title, "세진"), time, ...extra });
assert.ok(!isSameConcert(at("세진 Episode", "14:00"), at("세진 Episode", "19:00")));
assert.ok(isSameConcert(at("세진 Episode", "19:00"), at("세진 Episode", "19:30"))); // 입장/시작 차이
assert.ok(isSameConcert(at("2026 ○○ 페스티벌", "12:00"), at("2026 ○○ 페스티벌", "18:00")));

// 이틀 공연·투어 회차는 날짜가 다르면 별도 공연(라인업이 같아도) — 기간으로 합치지 않음
assert.ok(!isSameConcert(at("정우 단독 공연", "19:00", { artistNames: "정우" }), { ...at("정우 단독 공연", "17:00"), artistNames: "정우", date: "2026-12-21" }));
assert.ok(!isSameConcert(ev("정우 단독 공연", "정우"), ev("정우 단독 공연", "정우", "롤링홀", "2026-12-21")));
// 잘못 합쳐진 기간(12/22~25)이 스스로 '페스티벌 신호'가 되어 다음 회차를 빨아들이지 않음
assert.ok(!isSameConcert({ ...ev("크라잉넛 단독콘서트", "크라잉넛"), date: "2026-12-22", endDate: "2026-12-25" }, ev("크라잉넛 단독콘서트", "크라잉넛", "롤링홀", "2026-12-27")));
// 페스티벌은 날짜별로 따로 수집돼도 인접하면 하나의 기간으로 병합
assert.ok(isSameConcert(ev("2026 ○○ 페스티벌", "A"), ev("2026 ○○ 페스티벌", "B", "롤링홀", "2026-12-21")));

// 날짜 옆 요일 검증 (지난 공연이 미래 날짜로 옮겨진 오추출 차단)
const { dateContradictsWeekday: wd, captionLacksDay: lacks } = jiti("../lib/ai-event-prompt.ts");
assert.ok(lacks("MYY. Korea Live Show Announced! see you in Seoul", "2027-01-01")); // 날짜 지어냄
assert.ok(!lacks("𝟭𝟮.𝟯𝟭(목) 단 하루", "2026-12-31")); // 장식 숫자
assert.ok(!lacks("1월 9일 롤링홀", "2027-01-09"));
assert.ok(lacks("12월 19일", "2026-12-09")); // 19 안의 9는 별개
assert.ok(wd("토요일을 울림 17일(토) 우주의상실", "2026-12-17")); // 12/17은 목요일
assert.ok(!wd("토요일을 울림 17일(토) 우주의상실", "2026-10-17"));
assert.ok(!wd("2026.12.19 (토) 7PM 2026.12.20 (일) 5PM", "2026-12-20"));
assert.ok(!wd("12/19 (SAT) 7PM", "2026-12-19"));
assert.ok(wd("12/19 (SAT) 7PM", "2027-12-19")); // 2027-12-19는 일요일
assert.ok(!wd("요일 표기 없음 12월 17일", "2026-12-17"));

console.log("ok");
