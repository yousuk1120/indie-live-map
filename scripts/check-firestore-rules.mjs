// firestore.rules의 events 쓰기 규칙 점검 (에뮬레이터 전용 — 운영 DB에 접속하지 않음).
// 실행: npm run test:rules   (Java 21+ 필요)
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, beforeEach, test } from "node:test";
import { initializeApp, deleteApp } from "firebase/app";
import {
  addDoc, collection, connectFirestoreEmulator, deleteDoc, deleteField, doc, getDoc, initializeFirestore,
  serverTimestamp, setDoc, setLogLevel, terminate, updateDoc,
} from "firebase/firestore";
import admin from "firebase-admin";

const require = createRequire(import.meta.url);
const jiti = require("jiti")(import.meta.url);
const { mergeConcerts } = jiti("../lib/event-merge.ts");
const { ADMIN_EMAILS } = jiti("../lib/admin-config.ts");

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
if (!emulator) throw new Error("에뮬레이터 안에서만 실행하세요: npm run test:rules");
const [host, port] = emulator.split(":");
const projectId = "demo-rules"; // demo- 접두사 = 실제 프로젝트로 연결 불가

setLogLevel("silent");
const adminDb = admin.initializeApp({ projectId }).firestore();
const { FieldValue } = admin.firestore;

const apps = [];
function clientDb(name, user) {
  const app = initializeApp({ projectId, apiKey: "demo" }, name);
  const db = initializeFirestore(app, {});
  connectFirestoreEmulator(db, host, Number(port), user ? { mockUserToken: user } : undefined);
  apps.push({ app, db });
  return db;
}
const owner = clientDb("owner", { sub: "owner", email: ADMIN_EMAILS[0] });
const others = {
  "다른 이메일": clientDb("other", { sub: "other", email: "someone@example.com" }),
  "익명 로그인": clientDb("anon", { sub: "anon" }),
  "비로그인": clientDb("guest"),
};

// 서버(Admin SDK)만 쓰는 필드
const SERVER_FIELDS = {
  ticketOpenBackfilledAt: FieldValue.serverTimestamp(),
  ticketOpenNotifiedAt: FieldValue.serverTimestamp(),
  reminderNotifiedAt: FieldValue.serverTimestamp(),
  posterLocked: true,
  posterUnavailable: true,
  lastPush: { sent: 1, failed: 0, targeted: 1, at: "2026-12-28T00:00:00.000Z" },
};
const BASE = {
  title: "세진 단독 공연", date: "2026-12-30", endDate: "", time: "19:00", venueName: "롤링홀",
  artistNames: "세진", sourceUrl: "", instagramUrl: "", price: "", posterUrl: "https://example.com/a.jpg",
  ticketOpenAt: "", dayLineups: [],
};
const incoming = { ...BASE, artistNames: "세진, 뷰렛", price: "예매 30,000원", posterUrl: "https://example.com/b.jpg" };

const seedRef = adminDb.collection("events").doc("e1");
const seed = (extra = {}) => seedRef.set({ ...BASE, createdAt: FieldValue.serverTimestamp(), autoPublished: true, ...extra });
const target = (db) => doc(db, "events", "e1");
const allowed = (p) => p;
const denied = (p) => assert.rejects(p, { code: "permission-denied" });

beforeEach(() => seed(SERVER_FIELDS));
after(async () => {
  for (const { app, db } of apps) { await terminate(db); await deleteApp(app); }
  await admin.app().delete();
});

// ── 허용: 서버 필드가 있는 공연의 관리자 수정 ──
test("서버 필드가 없는 공연 수정", async () => {
  await seed();
  await allowed(updateDoc(target(owner), { title: "수정" }));
});
for (const [field, value] of Object.entries(SERVER_FIELDS)) {
  test(`${field}가 있는 공연 수정`, async () => {
    await seed({ [field]: value });
    await allowed(updateDoc(target(owner), { title: "수정", timetableImageUrl: "" }));
    assert.ok(field in (await seedRef.get()).data());
  });
}
test("포스터 채우기 (posterUrl만)", () => allowed(updateDoc(target(owner), { posterUrl: "https://example.com/c.jpg" })));
test("후보 병합 (mergeConcerts 결과 저장) — 잠긴 포스터 유지", async () => {
  const existing = { id: "e1", ...(await getDoc(target(owner))).data() };
  const merged = mergeConcerts(existing, incoming);
  assert.equal(merged.posterLocked, true); // 병합 경로는 기존 잠금 값을 그대로 다시 씀
  await allowed(updateDoc(target(owner), { ...merged, updatedAt: serverTimestamp() }));
  const saved = (await seedRef.get()).data();
  assert.equal(saved.posterUrl, BASE.posterUrl);
  assert.equal(saved.artistNames, "세진, 뷰렛");
});
test("잠기지 않은 공연에 병합 — posterLocked를 새로 쓰지 않음", async () => {
  await seed();
  const merged = mergeConcerts({ id: "e1", ...(await getDoc(target(owner))).data() }, { ...incoming, posterLocked: true });
  assert.equal("posterLocked" in merged, false);
  await allowed(updateDoc(target(owner), { ...merged, updatedAt: serverTimestamp() }));
});
test("중복 정리 (문서 전체를 그대로 다시 쓰기)", async () => {
  const existing = (await getDoc(target(owner))).data();
  await allowed(updateDoc(target(owner), { ...existing, ...mergeConcerts(existing, incoming) }));
});
test("관리자 등록·삭제", async () => {
  await allowed(addDoc(collection(owner, "events"), { ...BASE, createdAt: serverTimestamp(), autoPublished: true }));
  await allowed(deleteDoc(target(owner)));
});

// ── 거부: 관리자라도 서버 필드·알 수 없는 필드는 못 씀 ──
const CHANGED = {
  ticketOpenBackfilledAt: serverTimestamp(), ticketOpenNotifiedAt: serverTimestamp(), reminderNotifiedAt: serverTimestamp(),
  posterLocked: false, posterUnavailable: false, lastPush: { sent: 99 }, unknownField: "x",
};
for (const [field, value] of Object.entries(CHANGED)) {
  test(`${field}: 추가·변경·삭제·등록 거부`, async () => {
    await denied(updateDoc(target(owner), { title: "수정", [field]: value })); // 변경 (unknownField는 추가)
    if (field in SERVER_FIELDS) await denied(updateDoc(target(owner), { [field]: deleteField() }));
    await seed();
    await denied(updateDoc(target(owner), { title: "수정", [field]: value })); // 추가
    await denied(addDoc(collection(owner, "events"), { ...BASE, [field]: value })); // 등록
  });
}
test("필드 형식·길이 검증은 수정에서도 유지", async () => {
  await denied(updateDoc(target(owner), { title: "" }));
  await denied(updateDoc(target(owner), { title: "가".repeat(301) }));
  await denied(updateDoc(target(owner), { title: deleteField() }));
  await denied(updateDoc(target(owner), { price: 30000 }));
  await denied(setDoc(target(owner), BASE)); // 덮어쓰기로 서버 필드를 지우는 것도 거부
});

// ── 거부: 관리자가 아닌 사용자 ──
for (const [who, db] of Object.entries(others)) {
  test(`${who}: 읽기만 가능`, async () => {
    assert.ok((await getDoc(target(db))).exists());
    await denied(updateDoc(target(db), { title: "수정" }));
    await denied(addDoc(collection(db, "events"), BASE));
    await denied(deleteDoc(target(db)));
  });
}
