// 실행: npx jiti scripts/check-kst-today.mjs  (TZ=UTC / TZ=Asia/Seoul 둘 다 같은 결과여야 함)
// KST 2026-12-07 03:00 (= UTC 12-06 18:00) 새벽 구간으로 시계를 고정해 서버(UTC)·브라우저(KST) 판정이 같은지 확인
import assert from "node:assert/strict";
Date.now = () => Date.parse("2026-12-06T18:00:00Z");
const { kstToday, daysFromKstToday, getDaysUntil, isFutureEvent } = await import("../lib/events.ts");

assert.equal(kstToday(), "2026-12-07");
assert.equal(daysFromKstToday("2026-12-08"), 1);
assert.equal(getDaysUntil({ date: "2026-12-07" }), "TODAY");
assert.equal(getDaysUntil({ date: "2026-12-09" }), "D-2");
assert.equal(getDaysUntil({ date: "2026-12-20" }), "");
assert.equal(isFutureEvent({ date: "2026-12-07" }), true, "오늘 공연은 목록에 포함");
assert.equal(isFutureEvent({ date: "2026-12-06" }), false, "어제 공연은 제외");
assert.equal(isFutureEvent({ date: "2026-12-05", endDate: "2026-12-07" }), true, "오늘 끝나는 페스티벌 포함");
console.log(`OK (TZ=${process.env.TZ ?? "local"})`);
