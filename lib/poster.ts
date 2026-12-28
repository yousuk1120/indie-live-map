// 포스터 이미지 영구화 (서버 전용) — Firebase Storage에 저장.
//
// 인스타그램 CDN 이미지는 서명된 임시 URL이라 며칠 뒤 만료됩니다.
// Firebase Storage(기존 서비스계정 자격증명으로 동작 — 별도 토큰 불필요)에 복사해
// 영구 다운로드 URL로 바꿉니다. 설정/업로드 실패 시 원본 URL을 그대로 반환합니다.

let _lastError = "";
export function getLastPersistError(): string {
  return _lastError;
}

// 외부 호출이 멈춰도 크론 300초를 넘기지 않도록 하는 상한. @vercel/blob은 스토어 오류 시
// 기본 10회 지수 백오프로 재시도해 업로드 1건이 몇 분씩 걸릴 수 있어 반드시 끊어야 합니다.
const DOWNLOAD_TIMEOUT_MS = 10_000;
const UPLOAD_TIMEOUT_MS = 10_000;

// 화면에서 쓰는 최대 폭(proxiedImage 1080)에 맞춰 줄여 저장 — 원본 그대로 두면 무료 1GB가 금방 참.
async function compressPoster(data: Buffer, contentType: string): Promise<{ data: Buffer; contentType: string; ext: string }> {
  try {
    const { default: sharp } = await import("sharp");
    const out = await sharp(data).rotate().resize({ width: 1080, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    if (out.length < data.length) return { data: out, contentType: "image/webp", ext: "webp" };
  } catch (e) {
    console.warn("[poster] 압축 실패 — 원본으로 저장:", e);
  }
  return { data, contentType, ext: "jpg" };
}

export function isPersistedUrl(url: string): boolean {
  return (
    url.includes("firebasestorage.googleapis.com") ||
    url.includes("storage.googleapis.com") ||
    url.includes(".blob.vercel-storage.com")
  );
}

export async function persistPosterImage(url: string): Promise<string> {
  _lastError = ""; // 저장소 오류 여부를 호출부가 이번 호출 기준으로 판단할 수 있게 초기화
  if (!url) return "";
  if (isPersistedUrl(url)) return url; // 이미 영구 저장된 URL

  try {
    let original: Buffer;
    let originalType: string;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) return url;
      original = Buffer.from(await res.arrayBuffer());
      originalType = res.headers.get("content-type") || "image/jpeg";
    } catch (e) {
      // 인스타 주소 만료·접속 불가는 저장소 문제가 아니므로 _lastError에 남기지 않음
      console.warn("[poster] 원본 이미지 다운로드 실패 (원본 URL 유지):", e);
      return url;
    }
    if (original.length === 0 || original.length > 8 * 1024 * 1024) return url;

    const { data, contentType, ext } = await compressPoster(original, originalType);

    // 1순위: Firebase Storage (기존 서비스계정 자격증명 — 토큰 불필요).
    const { getAdminStorageBucket, candidateBucketNames } = await import("@/lib/firebase/admin");
    for (const name of candidateBucketNames()) {
      const bucket = await getAdminStorageBucket(name);
      if (!bucket) continue;
      try {
        const downloadToken = crypto.randomUUID();
        const objectPath = `posters/${crypto.randomUUID()}.${ext}`;
        await bucket.file(objectPath).save(data, {
          contentType,
          resumable: false,
          timeout: UPLOAD_TIMEOUT_MS,
          metadata: { metadata: { firebaseStorageDownloadTokens: downloadToken } },
        });
        return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(
          objectPath
        )}?alt=media&token=${downloadToken}`;
      } catch (e) {
        _lastError = String((e as { message?: string })?.message || e).slice(0, 200);
        // 다음 버킷 이름 후보로
      }
    }

    // 2순위: Vercel Blob (BLOB_READ_WRITE_TOKEN 정적 토큰). 스토어가 비공개(private)로
    // 설정돼 있으므로 access: 'private'로 저장해야 합니다. (public으로 저장하면
    // "Cannot use public access on a private store" 에러로 영구화가 통째로 실패 →
    // 인스타 만료 URL이 그대로 남아 며칠 뒤 포스터가 사라집니다.)
    // 표시할 때는 /api/proxy-image가 BLOB_READ_WRITE_TOKEN으로 인증해 서빙합니다.
    if (process.env.BLOB_READ_WRITE_TOKEN) {
      try {
        const { put } = await import("@vercel/blob");
        const stored = await put(`posters/${crypto.randomUUID()}.${ext}`, data, {
          access: "private", // 스토어가 private 설정 — public으로 저장하면 영구화 전체 실패
          contentType,
          token: process.env.BLOB_READ_WRITE_TOKEN,
          abortSignal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });
        _lastError = ""; // Firebase 후보가 실패했어도 Blob 저장에 성공했으면 정상
        return stored.url;
      } catch (e) {
        _lastError = String((e as { message?: string })?.message || e).slice(0, 200);
      }
    }

    return url;
  } catch (error) {
    _lastError = String((error as { message?: string })?.message || error).slice(0, 300);
    console.warn("[poster] 포스터 영구화 실패 (원본 URL 유지):", error);
    return url;
  }
}
