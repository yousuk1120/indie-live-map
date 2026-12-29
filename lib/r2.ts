// Cloudflare R2(비공개 버킷) 접근 — 서버 전용.
// 필요한 환경변수: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
// 저장 주소는 https://<계정>.r2.cloudflarestorage.com/<버킷>/posters/... 이고 서명 없이는 열리지 않으므로,
// 화면에는 항상 /api/proxy-image를 거쳐 보여줍니다.
import { AwsClient } from "aws4fetch";

function config() {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = process.env.R2_BUCKET?.trim();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  return {
    baseUrl: `https://${accountId}.r2.cloudflarestorage.com/${bucket}/`,
    // retries: 기본 10회 재시도는 크론 시간을 잡아먹으므로 1회만
    client: new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto", retries: 1 }),
  };
}

export function isR2Configured(): boolean {
  return config() !== null;
}

// 우리 버킷의 포스터 주소인지. 다른 버킷·경로에 우리 키로 서명해 주지 않기 위한 검사이기도 합니다.
export function isOwnR2Url(url: string): boolean {
  const c = config();
  if (!c) return false;
  try {
    const parsed = new URL(url);
    return !parsed.search && parsed.href.startsWith(`${c.baseUrl}posters/`);
  } catch {
    return false;
  }
}

export async function putToR2(key: string, data: Buffer, contentType: string, timeoutMs: number): Promise<string> {
  const c = config();
  if (!c) throw new Error("R2 환경변수 미설정");
  const url = c.baseUrl + key;
  const res = await c.client.fetch(url, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body: new Uint8Array(data),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`R2 업로드 실패 ${res.status}: ${(await res.text()).slice(0, 120)}`);
  return url;
}

export async function getFromR2(url: string, timeoutMs = 10_000): Promise<Response> {
  const c = config();
  if (!c || !isOwnR2Url(url)) throw new Error("R2 주소가 아니거나 환경변수 미설정");
  return c.client.fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
}
