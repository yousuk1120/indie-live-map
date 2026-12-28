// 인스타 공식 API(Business Discovery)로 공개 비즈니스·크리에이터 계정의 최근 게시물을 가져옵니다. 무료.
// IG_GRAPH_TOKEN(페이지 액세스 토큰) + IG_GRAPH_USER_ID(우리 인스타 프로페셔널 계정 id)가 있어야 켜지고,
// 없으면 "unconfigured"를 돌려 호출부가 기존 Apify 수집을 그대로 씁니다.
// 개인(비프로페셔널) 계정은 공식 API로 조회되지 않으므로("not-found") 그 계정만 Apify로 가져옵니다.
// 토큰 발급: scripts/ig-graph-setup.mjs

export type LatestPost = { instaLink: string; caption: string; posterUrl: string };

export type GraphResult =
  | { ok: true; posts: LatestPost[] }
  | { ok: false; reason: "unconfigured" | "not-found" | "token" | "blocked" | "error"; detail?: string };

type GraphMedia = {
  caption?: string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
};

const MEDIA_FIELDS = "caption,media_url,thumbnail_url,permalink";

export async function fetchLatestPostsViaGraph(username: string, limit = 10): Promise<GraphResult> {
  const token = process.env.IG_GRAPH_TOKEN;
  const igUserId = process.env.IG_GRAPH_USER_ID;
  if (!token || !igUserId) return { ok: false, reason: "unconfigured" };

  const fields = `business_discovery.username(${username}){media.limit(${limit}){${MEDIA_FIELDS}}}`;
  const url =
    `https://graph.facebook.com/${encodeURIComponent(igUserId)}` +
    `?fields=${encodeURIComponent(fields)}&access_token=${encodeURIComponent(token)}`;

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      const err = body.error || {};
      const detail = `${res.status} code=${err.code ?? "?"}/${err.error_subcode ?? "?"} ${String(err.message || "").slice(0, 150)}`;
      // 190 = 토큰 만료·무효 → 관리자 알림 대상. 110/100 + 사용자 없음 = 개인 계정·없는 계정 → Apify로.
      if (err.code === 190) return { ok: false, reason: "token", detail };
      // 200 "API access blocked" = Meta가 앱 자체를 막은 상태 → 모든 계정이 Apify(유료)로 새므로 알림 대상
      if (err.code === 200) return { ok: false, reason: "blocked", detail };
      if (err.code === 110 || err.code === 100 || /cannot be found|not a business/i.test(err.message || "")) {
        return { ok: false, reason: "not-found", detail };
      }
      return { ok: false, reason: "error", detail };
    }
    const media: GraphMedia[] = body.business_discovery?.media?.data ?? [];
    const posts = media
      .filter((m) => m.permalink)
      .map((m) => ({
        instaLink: m.permalink as string,
        caption: m.caption ?? "",
        // 동영상은 media_url이 영상 파일이라 썸네일을 포스터로 씀(저작권 오디오 영상은 media_url 자체가 빠짐)
        posterUrl: m.thumbnail_url ?? m.media_url ?? "",
      }));
    return { ok: true, posts };
  } catch (e) {
    return { ok: false, reason: "error", detail: e instanceof Error ? e.message : String(e) };
  }
}
