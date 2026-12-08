// 티켓북 관람 기록 → 포스터 벽·연말 결산 카드용 집계 (순수 함수, 서버/클라이언트 공용)

type RecapRecord = {
  id: string;
  title?: string;
  venueName?: string;
  artistNames?: string;
  posterUrl?: string;
  watchedDate: string;
};

export type Recap = {
  year: string;
  count: number;
  topVenues: Array<{ name: string; count: number }>;
  topArtists: Array<{ name: string; count: number }>; // 2회 이상 본 아티스트만
  busiestMonth: { month: number; count: number } | null;
  posters: string[]; // 최근 관람순, 최대 9장
};

// 외부 포스터는 같은 출처 프록시로 — 비공개 Blob 인증 + 캔버스에 그려도 저장이 막히지 않게(tainted canvas 방지)
export function posterSrc(url?: string): string {
  if (!url) return "";
  return url.startsWith("http") ? `/api/proxy-image?url=${encodeURIComponent(url)}` : url;
}

// 관람 기록이 있는 연도들(최신순)
export function recordYears(records: RecapRecord[]): string[] {
  return [...new Set(records.map((r) => (r.watchedDate || "").slice(0, 4)).filter((y) => /^\d{4}$/.test(y)))].sort().reverse();
}

function topCounts(names: string[], limit: number, min = 1): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) || 0) + 1);
  return [...counts.entries()]
    .filter(([, c]) => c >= min)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ko"))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

export function buildRecap(records: RecapRecord[], year: string): Recap {
  const list = records
    .filter((r) => (r.watchedDate || "").startsWith(year))
    .sort((a, b) => (a.watchedDate < b.watchedDate ? 1 : -1));

  const venues = list.map((r) => (r.venueName || "").trim()).filter(Boolean);
  // 라인업이 긴 페스티벌은 팀마다 1회씩 세면 순위가 무의미해져, 출연 6팀 이하 공연만 셉니다.
  const artists = list.flatMap((r) => {
    const names = (r.artistNames || "").split(",").map((s) => s.trim()).filter(Boolean);
    return names.length <= 6 ? [...new Set(names)] : [];
  });
  const months = topCounts(list.map((r) => r.watchedDate.slice(5, 7)).filter(Boolean), 1);

  return {
    year,
    count: list.length,
    topVenues: topCounts(venues, 3),
    topArtists: topCounts(artists, 3, 2),
    busiestMonth: months[0] ? { month: Number(months[0].name), count: months[0].count } : null,
    posters: list.map((r) => r.posterUrl || "").filter(Boolean).slice(0, 9),
  };
}
