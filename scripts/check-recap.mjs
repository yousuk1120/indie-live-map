// 연말 결산 집계 점검. 실행: node scripts/check-recap.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const jiti = require("jiti")(import.meta.url);
const { buildRecap, recordYears, posterSrc } = jiti("../lib/recap.ts");

const r = (id, watchedDate, venueName, artistNames, posterUrl = "") => ({ id, watchedDate, venueName, artistNames, posterUrl });
const records = [
  r("1", "2026-03-02", "롤링홀", "세진, 소음발광", "https://x.blob.vercel-storage.com/a.jpg"),
  r("2", "2026-03-20", "롤링홀", "세진"),
  r("3", "2026-11-01", "클럽FF", "소음발광", "/local.jpg"),
  r("4", "2026-08-15", "인천 송도", Array.from({ length: 40 }, (_, i) => `팀${i}`).join(", ")), // 페스티벌: 아티스트 집계 제외
  r("5", "2025-12-24", "롤링홀", "세진"),
];

const y = buildRecap(records, "2026");
assert.equal(y.count, 4);
assert.deepEqual(y.topVenues[0], { name: "롤링홀", count: 2 });
assert.deepEqual(y.topArtists.map((a) => a.name), ["세진", "소음발광"]); // 2회 이상만, 페스티벌 40팀 제외
assert.deepEqual(y.busiestMonth, { month: 3, count: 2 });
assert.deepEqual(y.posters, ["/local.jpg", "https://x.blob.vercel-storage.com/a.jpg"]); // 최근 관람순
assert.deepEqual(recordYears(records), ["2026", "2025"]);
assert.equal(buildRecap(records, "2024").count, 0);
assert.equal(posterSrc("https://a.com/p.jpg"), "/api/proxy-image?url=https%3A%2F%2Fa.com%2Fp.jpg");
assert.equal(posterSrc("/local.jpg"), "/local.jpg");

console.log("ok");
