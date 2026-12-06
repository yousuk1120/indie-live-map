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

console.log("ok");
