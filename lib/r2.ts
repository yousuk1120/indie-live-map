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

// 값이 잘못 들어갔을 때(다른 칸에 넣음, 주소를 통째로 넣음 등) 어느 변수인지 알려줍니다. 값 자체는 절대 담지 않습니다.
function formatProblem(): string {
  const bad: string[] = [];
  if (!/^[0-9a-f]{32}$/i.test(process.env.R2_ACCOUNT_ID?.trim() || "")) bad.push("R2_ACCOUNT_ID(32자리 영숫자)");
  if (!/^[0-9a-f]{32}$/i.test(process.env.R2_ACCESS_KEY_ID?.trim() || "")) bad.push("R2_ACCESS_KEY_ID(32자리 영숫자)");
  if (!/^[0-9a-f]{64}$/i.test(process.env.R2_SECRET_ACCESS_KEY?.trim() || "")) bad.push("R2_SECRET_ACCESS_KEY(64자리 영숫자)");
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(process.env.R2_BUCKET?.trim() || "")) bad.push("R2_BUCKET(버킷 이름)");
  return bad.length ? ` / 형식이 다른 환경변수: ${bad.join(", ")}` : "";
}

// 오류 문구에 키 값이 섞여 로그나 알림으로 나가지 않도록 가립니다.
function redact(text: string): string {
  let out = text;
  for (const v of [process.env.R2_SECRET_ACCESS_KEY, process.env.R2_ACCESS_KEY_ID, process.env.R2_ACCOUNT_ID]) {
    if (v?.trim()) out = out.split(v.trim()).join("***");
  }
  return out;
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
  let reason: string;
  try {
    // client.fetch로 바로 보내면 본문이 스트림이 되어 Content-Length가 빠지고 R2가 411로 거부함.
    // 서명만 받고, 본문은 바이트 그대로 넘겨 길이가 붙게 합니다.
    const signed = await c.client.sign(url, { method: "PUT", headers: { "Content-Type": contentType } });
    const res = await fetch(url, {
      method: "PUT",
      headers: signed.headers,
      body: new Uint8Array(data),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return url;
    // S3 오류 XML에서 코드만 (예: AccessDenied, NoSuchBucket, SignatureDoesNotMatch)
    const code = /<Code>([^<]*)<\/Code>/.exec(await res.text())?.[1] ?? "";
    reason = `${res.status} ${code}`.trim();
  } catch (e) {
    const err = e as { message?: string; cause?: { code?: string } };
    reason = [err.message, err.cause?.code].filter(Boolean).join(" ");
  }
  throw new Error(redact(`R2 업로드 실패: ${reason}`).slice(0, 120) + formatProblem());
}

export async function getFromR2(url: string, timeoutMs = 10_000): Promise<Response> {
  const c = config();
  if (!c || !isOwnR2Url(url)) throw new Error("R2 주소가 아니거나 환경변수 미설정");
  return c.client.fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
}
