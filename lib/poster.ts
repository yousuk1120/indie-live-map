// 포스터 이미지 영구화 (서버 전용) — Cloudflare R2에 저장.
//
// 인스타그램 CDN 이미지는 서명된 임시 URL이라 며칠 뒤 만료됩니다. R2에 복사해 만료되지 않는 주소로
// 바꿉니다. 설정/업로드 실패 시 원본 URL을 그대로 반환합니다.
// R2 환경변수가 없으면 예전 방식(Firebase Storage → Vercel Blob)으로 저장합니다.
import { getFromR2, isOwnR2Url, isR2Configured, putToR2 } from "@/lib/r2";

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
    url.includes(".blob.vercel-storage.com") ||
    url.includes(".r2.cloudflarestorage.com")
  );
}

export function isBlobUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && hostname.endsWith(".blob.vercel-storage.com");
  } catch {
    return false;
  }
}

// 포스터 이미지를 내려받습니다. 비공개 저장소(R2, Vercel Blob)는 각자의 키로 인증합니다.
export async function fetchPosterImage(url: string, headers: Record<string, string> = {}): Promise<Response> {
  if (isOwnR2Url(url)) return getFromR2(url, DOWNLOAD_TIMEOUT_MS);
  const blobToken = process.env.BLOB_READ_WRITE_TOKEN;
  return fetch(url, {
    headers: isBlobUrl(url) && blobToken ? { ...headers, Authorization: `Bearer ${blobToken}` } : headers,
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
}

// Vercel Blob에 있던 포스터를 R2로 복사하고 새 주소를 돌려줍니다.
// 원본을 못 읽으면(스토어 정지 등) 빈 문자열, R2 저장에 실패하면 예외.
export async function copyBlobPosterToR2(url: string): Promise<string> {
  let original: Buffer;
  let originalType: string;
  try {
    const res = await fetchPosterImage(url);
    originalType = res.headers.get("content-type") || "image/jpeg";
    if (!res.ok || !originalType.startsWith("image/")) return "";
    original = Buffer.from(await res.arrayBuffer());
  } catch {
    return "";
  }
  if (original.length === 0) return "";
  const { data, contentType, ext } = await compressPoster(original, originalType);
  return putToR2(`posters/${crypto.randomUUID()}.${ext}`, data, contentType, UPLOAD_TIMEOUT_MS);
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

    if (isR2Configured()) {
      try {
        return await putToR2(`posters/${crypto.randomUUID()}.${ext}`, data, contentType, UPLOAD_TIMEOUT_MS);
      } catch (e) {
        _lastError = String((e as { message?: string })?.message || e).slice(0, 200);
        console.warn("[poster] R2 저장 실패 (원본 URL 유지):", _lastError);
        return url;
      }
    }

    // ── 여기부터 R2 미설정 시의 예전 방식 ──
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
