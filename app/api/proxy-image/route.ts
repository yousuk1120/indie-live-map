import { NextResponse } from "next/server";
import sharp from "sharp";

// 목록 카드는 원본(최대 3000px·수 MB) 대신 줄인 사본을 받습니다. 캐시 키 폭증을 막으려고 폭은 정해진 값만
const ALLOWED_WIDTHS = new Set([320, 640, 1080]);

// 실제 DB(2026-12-06 조회)의 포스터 주소: Vercel Blob 598건 + 인스타 CDN 4건. 저장 경로(lib/poster.ts)의 Firebase Storage 포함
const ALLOWED_HOST_SUFFIXES = [
  "cdninstagram.com",
  "fbcdn.net",
  "firebasestorage.googleapis.com",
  "storage.googleapis.com",
];

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get("url");
  const width = Number(searchParams.get("w")) || 0;

  if (!url) {
    return new NextResponse("Missing url parameter", { status: 400 });
  }

  // 아무 주소나 대신 가져오는 오픈 프록시·토큰 유출을 막기 위해 https + 허용 도메인만 통과
  let host: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") throw new Error("protocol");
    host = parsed.hostname;
  } catch {
    return new NextResponse("Invalid url", { status: 400 });
  }
  const isBlob = host.endsWith(".blob.vercel-storage.com");
  if (!isBlob && !ALLOWED_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) {
    return new NextResponse("Host not allowed", { status: 403 });
  }

  try {
    const fetchHeaders: Record<string, string> = {
      // 인스타그램 등 타겟 서버가 봇을 차단하거나 referer를 검사하는 것을 우회
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
    };

    // 기존 비공개(private)로 저장된 Vercel Blob 포스터 호환을 위해 헤더 추가
    if (isBlob && process.env.BLOB_READ_WRITE_TOKEN) {
      fetchHeaders["Authorization"] = `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`;
    }

    const response = await fetch(url, {
      headers: fetchHeaders,
    });

    if (!response.ok) {
      return new NextResponse("Failed to fetch image", { status: response.status });
    }

    const contentType = response.headers.get("content-type") || "image/jpeg";
    // 이미지 외(HTML 등)를 우리 도메인으로 서빙하면 XSS 통로가 됨. SVG도 스크립트를 품을 수 있어 제외
    if (!contentType.startsWith("image/") || contentType.includes("svg")) {
      return new NextResponse("Not an image", { status: 415 });
    }
    const original = Buffer.from(await response.arrayBuffer());
    let body: Buffer = original;
    let outType = contentType;
    if (ALLOWED_WIDTHS.has(width)) {
      try {
        body = await sharp(original).rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
        outType = "image/webp";
      } catch (e) {
        console.error("Proxy image resize failed, serving original:", e);
      }
    }

    return new NextResponse(new Uint8Array(body), {
      headers: {
        "Content-Type": outType,
        "Cache-Control": "public, max-age=31536000, immutable", // 1년 캐시
      },
    });
  } catch (error) {
    console.error("Proxy image error:", error);
    return new NextResponse("Internal Server Error", { status: 500 });
  }
}
