// 어떤 문서에서도 참조하지 않는 Vercel Blob 포스터를 찾아 정리합니다.
//
// 사용법 (.env.local에 Firebase 서비스계정 + BLOB_READ_WRITE_TOKEN 필요):
//   node scripts/clean-blobs.js            미리보기 — 개수·용량만 출력, 삭제 안 함
//   node scripts/clean-blobs.js --delete   실제 삭제 (되돌릴 수 없음)
//
// Firestore의 모든 컬렉션(하위 컬렉션 포함)을 읽어 문서에 적힌 포스터 경로를 모으고,
// 거기에 없는 posters/ 파일만 대상으로 삼습니다. 올린 지 24시간이 안 된 파일은 건드리지 않습니다.
const MIN_AGE_MS = 24 * 60 * 60 * 1000;

function addReferences(value, refs) {
  const text = JSON.stringify(value) || "";
  // URL이 인코딩돼 저장된 경우(posters%2F...)도 참조로 인정
  for (const m of text.matchAll(/posters(?:\/|%2F)([0-9a-f-]{36}\.[a-z]+)/gi)) refs.add(`posters/${m[1]}`.toLowerCase());
}

function findOrphans(blobs, refs, now = Date.now()) {
  return blobs.filter(
    (b) =>
      b.pathname.startsWith("posters/") &&
      !refs.has(b.pathname.toLowerCase()) &&
      now - new Date(b.uploadedAt).getTime() > MIN_AGE_MS
  );
}

async function collectReferences(db) {
  const refs = new Set();
  const walk = async (collections) => {
    for (const col of collections) {
      // listDocuments: 본문 없이 하위 컬렉션만 가진 문서도 빠뜨리지 않음
      const docs = await col.listDocuments();
      for (let i = 0; i < docs.length; i += 50) {
        await Promise.all(
          docs.slice(i, i + 50).map(async (ref) => {
            const [snap, subs] = await Promise.all([ref.get(), ref.listCollections()]);
            if (snap.exists) addReferences(snap.data(), refs);
            if (subs.length) await walk(subs);
          })
        );
      }
    }
  };
  await walk(await db.listCollections());
  return refs;
}

async function main() {
  const { loadEnv, initAdmin } = require("./_lib");
  const { list, del } = require("@vercel/blob");
  const env = loadEnv();
  const token = env.BLOB_READ_WRITE_TOKEN;
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN 미설정");
  process.env.VERCEL_BLOB_RETRIES ||= "2"; // 스토어 정지 시 기본 10회 재시도로 오래 멈추는 것 방지

  // Blob을 먼저 나열한 뒤 참조를 읽어야, 그 사이 새로 연결된 파일을 고아로 오판하지 않음
  const blobs = [];
  let cursor;
  do {
    const page = await list({ token, cursor, limit: 1000 });
    blobs.push(...page.blobs);
    cursor = page.cursor;
  } while (cursor);

  const refs = await collectReferences(initAdmin(env).firestore());
  const orphans = findOrphans(blobs, refs);
  const mb = (arr) => (arr.reduce((n, b) => n + b.size, 0) / 1e6).toFixed(0);
  console.log(`전체 ${blobs.length}개 ${mb(blobs)}MB · 문서가 참조하는 경로 ${refs.size}개 · 미사용 ${orphans.length}개 ${mb(orphans)}MB`);

  if (!blobs.some((b) => refs.has(b.pathname.toLowerCase()))) {
    throw new Error("사용 중인 파일이 하나도 안 잡힘 — 다른 프로젝트의 키일 수 있어 중단합니다.");
  }
  if (!process.argv.includes("--delete")) {
    console.log("미리보기입니다. 실제로 지우려면 --delete 를 붙이세요 (되돌릴 수 없음).");
    return;
  }
  for (let i = 0; i < orphans.length; i += 100) {
    await del(orphans.slice(i, i + 100).map((b) => b.url), { token });
    console.log(`삭제 ${Math.min(i + 100, orphans.length)}/${orphans.length}`);
    await new Promise((r) => setTimeout(r, 1000)); // 작업 속도 제한 회피
  }
}

module.exports = { addReferences, findOrphans };

if (require.main === module) {
  main().then(() => process.exit(0)).catch((e) => {
    console.error("실패:", e.message);
    process.exit(1);
  });
}
