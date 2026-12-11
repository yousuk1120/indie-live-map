// 인스타 공식 API 토큰 발급·점검 → .env.local에 IG_GRAPH_TOKEN / IG_GRAPH_USER_ID 기록.
//
// 준비(.env.local):
//   META_APP_ID, META_APP_SECRET   — developers.facebook.com 앱 > 앱 설정 > 기본 설정
//   IG_SHORT_TOKEN                 — Graph API 탐색기에서 받은 단기 사용자 토큰
//                                    (권한: instagram_basic, instagram_manage_insights,
//                                     pages_show_list, pages_read_engagement, business_management)
// 실행: node scripts/ig-graph-setup.mjs
//
// 단기(1시간) → 장기(60일) 사용자 토큰 → 페이지 토큰(장기 사용자 토큰에서 받으면 만료 없음) 순으로 교환하고,
// 실제 Business Discovery 조회가 되는지 확인한 뒤 저장합니다. 토큰 값은 화면에 출력하지 않습니다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env.local");
const raw = fs.readFileSync(envPath, "utf8");
const env = Object.fromEntries(
  raw.split(/\r?\n/).map((l) => l.match(/^([A-Z0-9_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].replace(/^"|"$/g, "")])
);
// 시크릿을 못 구하면(휴대폰에서 잘림) 탐색기의 "액세스 토큰 연장"으로 받은 장기 토큰을 IG_SHORT_TOKEN에 넣고 시크릿은 비워 둡니다.
for (const k of ["IG_SHORT_TOKEN"]) {
  if (!env[k]) throw new Error(`.env.local에 ${k}가 없습니다`);
}

const G = "https://graph.facebook.com";
const get = async (url) => {
  const res = await fetch(url);
  const body = await res.json();
  if (body.error) throw new Error(`${body.error.code}: ${body.error.message}`);
  return body;
};
const mask = (t) => `${t.slice(0, 6)}…(${t.length}자)`;

const long = env.META_APP_SECRET
  ? await get(
      `${G}/oauth/access_token?grant_type=fb_exchange_token&client_id=${env.META_APP_ID}` +
        `&client_secret=${env.META_APP_SECRET}&fb_exchange_token=${encodeURIComponent(env.IG_SHORT_TOKEN)}`
    )
  : { access_token: env.IG_SHORT_TOKEN }; // 이미 연장된 장기 토큰
console.log("장기 사용자 토큰:", mask(long.access_token));

const pages = await get(
  `${G}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}` +
    `&access_token=${encodeURIComponent(long.access_token)}`
);
const page = (pages.data || []).find((p) => p.instagram_business_account);
if (!page) {
  console.log("페이지 목록:", (pages.data || []).map((p) => p.name).join(", ") || "(없음)");
  throw new Error("인스타가 연결된 페이스북 페이지가 없습니다 — 페이지 설정 > Instagram 연결을 확인하세요");
}
const ig = page.instagram_business_account;
console.log(`페이지 '${page.name}' ↔ 인스타 @${ig.username} (${ig.id})`);

// 페이지 토큰으로 실제 조회 확인, 안 되면 장기 사용자 토큰(60일 만료)으로
let token = page.access_token;
const probe = (t) =>
  get(`${G}/${ig.id}?fields=${encodeURIComponent("business_discovery.username(rollinghall){media.limit(1){permalink}}")}&access_token=${encodeURIComponent(t)}`);
try {
  await probe(token);
  console.log("페이지 토큰으로 조회 OK (만료 없음)");
} catch (e) {
  console.log("페이지 토큰 조회 실패:", e.message, "→ 장기 사용자 토큰으로 재시도");
  token = long.access_token;
  await probe(token);
  console.log("장기 사용자 토큰으로 조회 OK — ⚠️ 60일 뒤 만료, 이 스크립트를 다시 실행해야 합니다");
}

const upsert = (text, key, value) =>
  new RegExp(`^${key}=.*$`, "m").test(text) ? text.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`) : `${text.trimEnd()}\n${key}=${value}\n`;
let out = upsert(raw, "IG_GRAPH_TOKEN", token);
out = upsert(out, "IG_GRAPH_USER_ID", ig.id);
out = out.replace(/^IG_SHORT_TOKEN=.*\r?\n?/m, ""); // 단기 토큰은 지움
fs.writeFileSync(envPath, out);
console.log(".env.local 저장 완료: IG_GRAPH_TOKEN, IG_GRAPH_USER_ID — Vercel env에도 같은 값을 넣고 재배포하세요");
