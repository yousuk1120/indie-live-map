"use client";

// 공연 공유 카드 이미지 생성 — LP 테마 캔버스 (1080x1350, 인스타 피드 4:5)
// Web Share API 지원 시 바로 공유, 아니면 PNG 다운로드.

import { formatSchedule, type EventItem } from "@/lib/events";
import { posterSrc, type Recap } from "@/lib/recap";

const W = 1080;
const H = 1350;

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  if (lines.length === maxLines && words.join(" ") !== lines.join(" ")) {
    lines[maxLines - 1] = lines[maxLines - 1].slice(0, -1) + "…";
  }
  return lines;
}

function drawVinyl(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number) {
  // 디스크 본체
  ctx.fillStyle = "#0d0d0d";
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  // 그루브
  ctx.strokeStyle = "#262626";
  ctx.lineWidth = 2;
  for (let gr = r * 0.42; gr < r * 0.96; gr += 7) {
    ctx.beginPath();
    ctx.arc(cx, cy, gr, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 반사광
  const sheen = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
  sheen.addColorStop(0, "rgba(255,255,255,0.10)");
  sheen.addColorStop(0.4, "rgba(255,255,255,0)");
  sheen.addColorStop(1, "rgba(255,255,255,0.05)");
  ctx.fillStyle = sheen;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  // 오렌지 라벨
  const label = ctx.createRadialGradient(cx - r * 0.1, cy - r * 0.1, 0, cx, cy, r * 0.3);
  label.addColorStop(0, "#e87c51");
  label.addColorStop(1, "#d95a2b");
  ctx.fillStyle = label;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.3, 0, Math.PI * 2);
  ctx.fill();

  // 스핀들 홀
  ctx.fillStyle = "#111";
  ctx.beginPath();
  ctx.arc(cx, cy, r * 0.05, 0, Math.PI * 2);
  ctx.fill();

  // 외곽 림
  ctx.strokeStyle = "#303030";
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();
}

function drawTrackedText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, spacing: number) {
  let cursor = x;
  for (const ch of text) {
    ctx.fillText(ch, cursor, y);
    cursor += ctx.measureText(ch).width + spacing;
  }
}

export async function shareEventImage(event: EventItem): Promise<void> {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    alert("이미지 생성을 지원하지 않는 브라우저입니다.");
    return;
  }

  const font = '"Pretendard Variable", "Pretendard", -apple-system, sans-serif';

  // 배경
  ctx.fillStyle = "#111111";
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W * 0.15, 0, 0, W * 0.15, 0, W * 0.8);
  glow.addColorStop(0, "rgba(217,90,43,0.08)");
  glow.addColorStop(1, "rgba(217,90,43,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // 워드마크
  ctx.fillStyle = "#d95a2b";
  ctx.font = `700 30px ${font}`;
  drawTrackedText(ctx, "LIVE CLUB MAP", 88, 130, 9);

  // LP 디스크 (우측 상단)
  drawVinyl(ctx, W - 230, 250, 150);

  // 제목
  ctx.fillStyle = "#ffffff";
  ctx.font = `800 76px ${font}`;
  const titleLines = wrapText(ctx, event.title || "공연", W - 420, 3);
  let y = 320;
  for (const line of titleLines) {
    ctx.fillText(line, 88, y);
    y += 96;
  }

  // 구분선
  y += 8;
  ctx.fillStyle = "#2a2a2a";
  ctx.fillRect(88, y, W - 176, 2);
  y += 76;

  // 일정
  ctx.fillStyle = "#e87c51";
  ctx.font = `700 26px ${font}`;
  drawTrackedText(ctx, "WHEN", 88, y, 7);
  ctx.fillStyle = "#e0e0e0";
  ctx.font = `600 42px ${font}`;
  ctx.fillText(`${formatSchedule(event)}${event.time ? ` · ${event.time}` : ""}`, 88, y + 60);
  y += 150;

  // 장소
  if (event.venueName) {
    ctx.fillStyle = "#e87c51";
    ctx.font = `700 26px ${font}`;
    drawTrackedText(ctx, "WHERE", 88, y, 7);
    ctx.fillStyle = "#e0e0e0";
    ctx.font = `600 42px ${font}`;
    ctx.fillText(event.venueName, 88, y + 60);
    y += 150;
  }

  // 라인업
  if (event.artistNames) {
    ctx.fillStyle = "#e87c51";
    ctx.font = `700 26px ${font}`;
    drawTrackedText(ctx, "LINE UP", 88, y, 7);
    ctx.fillStyle = "#a3a3a3";
    ctx.font = `500 34px ${font}`;
    const lineupLines = wrapText(ctx, event.artistNames, W - 176, 4);
    let ly = y + 56;
    for (const line of lineupLines) {
      ctx.fillText(line, 88, ly);
      ly += 48;
    }
  }

  // 하단 푸터
  ctx.fillStyle = "#d95a2b";
  ctx.fillRect(0, H - 110, W, 4);
  ctx.fillStyle = "#777777";
  ctx.font = `600 26px ${font}`;
  drawTrackedText(ctx, "라이브클럽맵 · LIVE CLUB MAP", 88, H - 48, 3);

  await shareCanvas(canvas, `${(event.title || "공연").replace(/[\\/:*?"<>|]/g, "_").slice(0, 40)}.png`, event.title || "공연");
}

// 캔버스를 PNG로 — 모바일은 공유 시트, 데스크톱은 다운로드
async function shareCanvas(canvas: HTMLCanvasElement, fileName: string, title: string): Promise<void> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) {
    alert("이미지 생성에 실패했습니다.");
    return;
  }

  const file = new File([blob], fileName, { type: "image/png" });

  // 모바일(터치)에서는 Web Share로 공유/저장, 데스크톱에서는 바로 파일 다운로드.
  // 데스크톱 크롬은 파일 공유 시트가 어색하거나 실패할 수 있어 다운로드를 우선합니다.
  const isTouch =
    typeof navigator !== "undefined" &&
    (navigator.maxTouchPoints > 0 || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent));
  const canShareFiles =
    typeof navigator.share === "function" && !!navigator.canShare?.({ files: [file] });

  if (isTouch && canShareFiles) {
    try {
      await navigator.share({ files: [file], title });
      return;
    } catch (err) {
      // 사용자가 취소(AbortError)한 경우엔 다운로드하지 않고 종료. 그 외 실패는 다운로드로 폴백.
      if (err instanceof Error && err.name === "AbortError") return;
    }
  }

  downloadBlob(blob, fileName);
}

// ─── 연말 결산 카드 (1080x1920, 인스타 스토리 9:16) ───

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(() => resolve(null), 8000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = src; // posterSrc()가 같은 출처 프록시 주소를 주므로 캔버스가 오염되지 않음
  });
}

// object-fit: cover 처럼 가운데를 잘라 채움
function drawCover(ctx: CanvasRenderingContext2D, img: HTMLImageElement, x: number, y: number, w: number, h: number) {
  const scale = Math.max(w / img.width, h / img.height);
  const sw = w / scale;
  const sh = h / scale;
  ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, x, y, w, h);
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
  return `${t}…`;
}

export async function shareRecapImage(recap: Recap): Promise<void> {
  const RW = 1080;
  const RH = 1920;
  const canvas = document.createElement("canvas");
  canvas.width = RW;
  canvas.height = RH;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    alert("이미지 생성을 지원하지 않는 브라우저입니다.");
    return;
  }
  const font = '"Pretendard Variable", "Pretendard", -apple-system, sans-serif';
  const images = await Promise.all(recap.posters.map((p) => loadImage(posterSrc(p))));

  // 배경
  ctx.fillStyle = "#111111";
  ctx.fillRect(0, 0, RW, RH);
  const glow = ctx.createRadialGradient(RW * 0.2, 0, 0, RW * 0.2, 0, RW);
  glow.addColorStop(0, "rgba(217,90,43,0.14)");
  glow.addColorStop(1, "rgba(217,90,43,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, RW, RH);

  // 헤더
  ctx.fillStyle = "#d95a2b";
  ctx.font = `700 30px ${font}`;
  drawTrackedText(ctx, "LIVE CLUB MAP", 88, 150, 9);
  ctx.fillStyle = "#ffffff";
  ctx.font = `800 76px ${font}`;
  ctx.fillText(`${recap.year} 공연 결산`, 88, 260);
  ctx.fillStyle = "#e87c51";
  ctx.font = `800 150px ${font}`;
  const countText = String(recap.count);
  ctx.fillText(countText, 84, 440);
  const countW = ctx.measureText(countText).width;
  ctx.fillStyle = "#e0e0e0";
  ctx.font = `700 52px ${font}`;
  ctx.fillText("번의 라이브", 84 + countW + 24, 440);

  // 포스터 콜라주 3x3 (정사각 타일, 빈칸은 어두운 타일)
  const gap = 16;
  const tile = (RW - 176 - gap * 2) / 3;
  const top = 480;
  for (let i = 0; i < 9; i++) {
    const x = 88 + (i % 3) * (tile + gap);
    const y = top + Math.floor(i / 3) * (tile + gap);
    const img = images[i];
    if (img) {
      drawCover(ctx, img, x, y, tile, tile);
    } else {
      ctx.fillStyle = "#1c1c1c";
      ctx.fillRect(x, y, tile, tile);
      drawVinyl(ctx, x + tile / 2, y + tile / 2, tile * 0.28);
    }
  }

  // 통계 3줄
  const rows: Array<[string, string]> = [];
  if (recap.topVenues[0]) rows.push(["가장 많이 간 공연장", `${recap.topVenues[0].name} · ${recap.topVenues[0].count}회`]);
  if (recap.topArtists[0]) rows.push(["가장 많이 본 아티스트", `${recap.topArtists[0].name} · ${recap.topArtists[0].count}회`]);
  if (recap.busiestMonth) rows.push(["가장 바빴던 달", `${recap.busiestMonth.month}월 · ${recap.busiestMonth.count}회`]);
  let y = top + tile * 3 + gap * 2 + 90;
  for (const [label, value] of rows) {
    ctx.fillStyle = "#e87c51";
    ctx.font = `700 26px ${font}`;
    drawTrackedText(ctx, label, 88, y, 3);
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 46px ${font}`;
    ctx.fillText(fitText(ctx, value, RW - 176), 88, y + 60);
    y += 125;
  }

  // 푸터
  ctx.fillStyle = "#d95a2b";
  ctx.fillRect(0, RH - 110, RW, 4);
  ctx.fillStyle = "#777777";
  ctx.font = `600 26px ${font}`;
  drawTrackedText(ctx, "라이브클럽맵 · LIVE CLUB MAP", 88, RH - 48, 3);

  await shareCanvas(canvas, `${recap.year}_공연결산.png`, `${recap.year} 공연 결산`);
}

// Blob 파일 다운로드 — 크롬에서 다운로드가 취소되지 않도록 objectURL 폐기/정리를 지연시킵니다.
// (anchor.click() 직후 즉시 revoke하면 브라우저가 blob을 읽기 전에 URL이 사라져 다운로드가 실패)
function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  setTimeout(() => {
    anchor.remove();
    URL.revokeObjectURL(url);
  }, 4000);
}
