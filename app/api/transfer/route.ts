// 웹(Google 로그인) → 안드로이드 앱(로그인 없는 개인 계정)으로 기록 옮기기.
//  - POST { action: "create" }        : Google 로그인 사용자에게 10분짜리 일회용 코드 발급
//  - POST { action: "claim", code }   : 앱 사용자가 코드를 입력하면 관람기록·저장공연·찜을 자기 계정으로 복사
// 앱 웹뷰에선 Google 로그인이 막혀서, 기존 기록을 앱으로 가져올 유일한 길입니다.

import { randomInt } from "crypto";
import { NextResponse } from "next/server";
import { getAdminAuth, getAdminDb } from "@/lib/firebase/admin";

const CODE_TTL_MS = 10 * 60 * 1000;
// 헷갈리는 글자(0/O, 1/I/L) 제외 31자 × 8자리 ≈ 8.5e11 — 10분 안에 대입으로 맞히기 불가능한 크기
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function newCode(): string {
  return Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}

function uniq(list: unknown[]): string[] {
  return [...new Set(list.filter((x): x is string => typeof x === "string" && x.length > 0))];
}

export async function POST(req: Request) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const [adminAuth, db] = await Promise.all([getAdminAuth(), getAdminDb()]);
  if (!adminAuth || !db) return NextResponse.json({ ok: false, error: "서버 초기화 실패" }, { status: 500 });

  let decoded;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch {
    return NextResponse.json({ ok: false, error: "로그인 정보가 없어요. 앱을 다시 열어 주세요." }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as { action?: string; code?: string };

  if (body.action === "create") {
    if (decoded.firebase?.sign_in_provider === "anonymous") {
      return NextResponse.json({ ok: false, error: "Google로 로그인한 웹에서만 코드를 만들 수 있어요." }, { status: 403 });
    }
    const code = newCode();
    await db.collection("transferCodes").doc(code).set({ uid: decoded.uid, expiresAt: Date.now() + CODE_TTL_MS });
    return NextResponse.json({ ok: true, code, expiresInMinutes: CODE_TTL_MS / 60000 });
  }

  if (body.action === "claim") {
    const code = String(body.code || "").trim().toUpperCase();
    if (!/^[A-Z0-9]{8}$/.test(code)) {
      return NextResponse.json({ ok: false, error: "코드 8자리를 정확히 입력해 주세요." }, { status: 400 });
    }
    const ref = db.collection("transferCodes").doc(code);
    const snap = await ref.get();
    const data = snap.data() as { uid?: string; expiresAt?: number } | undefined;
    if (!data?.uid || (data.expiresAt || 0) < Date.now()) {
      if (snap.exists) await ref.delete();
      return NextResponse.json({ ok: false, error: "코드가 맞지 않거나 10분이 지났어요. 웹에서 새 코드를 받아 주세요." }, { status: 400 });
    }
    if (data.uid === decoded.uid) {
      return NextResponse.json({ ok: false, error: "같은 계정이라 옮길 기록이 없어요." }, { status: 400 });
    }
    await ref.delete(); // 일회용

    const src = db.collection("users").doc(data.uid);
    const dst = db.collection("users").doc(decoded.uid);
    const counts: Record<string, number> = {};
    for (const kind of ["bookmarks", "records"]) {
      const docs = (await src.collection(kind).get()).docs;
      const batch = db.batch();
      docs.forEach((d: { id: string; data: () => object }) => batch.set(dst.collection(kind).doc(d.id), d.data(), { merge: true }));
      await batch.commit();
      counts[kind] = docs.length;
    }
    const [sp, dp] = await Promise.all([
      src.collection("prefs").doc("artists").get(),
      dst.collection("prefs").doc("artists").get(),
    ]);
    const s = (sp.data() || {}) as { favorites?: unknown[]; hidden?: unknown[] };
    const d = (dp.data() || {}) as { favorites?: unknown[]; hidden?: unknown[] };
    const favorites = uniq([...(d.favorites || []), ...(s.favorites || [])]);
    await dst.collection("prefs").doc("artists").set({
      favorites,
      hidden: uniq([...(d.hidden || []), ...(s.hidden || [])]),
      updatedAt: new Date().toISOString(),
    });

    return NextResponse.json({
      ok: true,
      message: `관람 기록 ${counts.records}건, 저장한 공연 ${counts.bookmarks}건, 관심 아티스트 ${favorites.length}명을 가져왔어요.`,
    });
  }

  return NextResponse.json({ ok: false, error: "알 수 없는 요청" }, { status: 400 });
}
