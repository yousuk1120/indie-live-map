"use client";

// 티켓북 — 포스터 벽: 다녀온 공연 포스터를 연도별 격자로 모아 봅니다.

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { TicketRecord } from "@/lib/ticketbook";

// 외부 포스터는 같은 출처 프록시로 (비공개 Blob 인증)
function posterSrc(url?: string): string {
  if (!url) return "";
  return url.startsWith("http") ? `/api/proxy-image?url=${encodeURIComponent(url)}` : url;
}

export default function PosterWall({ records }: { records: TicketRecord[] }) {
  // 관람 기록이 있는 연도들(최신순)
  const years = useMemo(
    () => [...new Set(records.map((r) => (r.watchedDate || "").slice(0, 4)).filter((y) => /^\d{4}$/.test(y)))].sort().reverse(),
    [records],
  );

  return (
    <section className="animate-slide-up space-y-8">
      {years.map((year) => {
        const list = records
          .filter((r) => (r.watchedDate || "").startsWith(year))
          .sort((a, b) => (a.watchedDate < b.watchedDate ? 1 : -1));
        return (
          <div key={year}>
            <h2 className="mb-3 px-1 text-sm font-bold tabular-nums text-[var(--accent)]">
              {year}년 <span className="ml-1 text-[var(--muted)]">{list.length}회</span>
            </h2>
            <div className="grid grid-cols-3 gap-2 md:grid-cols-4 lg:grid-cols-5">
              {list.map((record) => (
                <PosterTile key={record.id} record={record} />
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function PosterTile({ record }: { record: TicketRecord }) {
  const router = useRouter();
  const [imgError, setImgError] = useState(false);
  const src = posterSrc(record.posterUrl);

  return (
    <button
      type="button"
      onClick={() => router.push(`/events/${record.id}`)}
      title={record.title || "공연"}
      className="group relative aspect-[4/5] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--panel-3)] transition-transform active:scale-95"
    >
      {src && !imgError ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt={record.title || "공연 포스터"}
          loading="lazy"
          onError={() => setImgError(true)}
          className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-gradient-to-br from-[var(--accent-soft)] via-[var(--panel-2)] to-[var(--panel-3)] p-2">
          <p className="line-clamp-3 text-center text-[11px] font-bold text-[var(--text-secondary)]">{record.title || "공연"}</p>
          <p className="text-[10px] tabular-nums text-[var(--muted)]">{record.watchedDate.slice(5).replace("-", ".")}</p>
        </div>
      )}
      {!!record.rating && (
        <span className="absolute bottom-1 right-1 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-bold text-[var(--fest-text)]">
          ★{record.rating}
        </span>
      )}
    </button>
  );
}
