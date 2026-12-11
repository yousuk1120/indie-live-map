"use client";

// 환경설정 화면 — 글자 크기 등 사용자 개인화 설정.
// 설정은 즉시 사이트 전체에 반영되며 localStorage에 저장됩니다.

import { useEffect, useState } from "react";
import PageShell from "../components/page-shell";
import AppHeader from "../components/app-header";
import {
  FONT_SIZE_LABELS,
  useSettings,
  type FontSize,
} from "../contexts/settings-context";
import { useArtistPrefs, normalizeArtistKey } from "@/lib/artist-prefs";
import { submitArtistRequest, useMyArtistRequests, type MyArtistRequest } from "@/lib/artist-requests";
import { useKnownArtistKeys } from "@/lib/known-artists";
import { useTicketbook } from "@/lib/ticketbook";
import { APK_URL, useInstall, useIsNativeApp } from "../components/use-install";
import {
  isPushSupported,
  getPermission,
  getStoredToken,
  enablePush,
  disablePush,
} from "@/lib/fcm";
import { isNativeApp } from "@/lib/native-app";
import { auth } from "@/lib/firebase/auth";

const FONT_SIZE_OPTIONS: { value: FontSize; preview: string }[] = [
  { value: "small", preview: "가" },
  { value: "normal", preview: "가" },
  { value: "large", preview: "가" },
];

export default function SettingsPage() {
  const { fontSize, setFontSize } = useSettings();
  const { favorites, hidden, addFavorite, removeFavorite, removeHidden } = useArtistPrefs();

  return (
    <PageShell>
      <AppHeader
        title="환경설정"
        subtitle="앱을 내 취향에 맞게 조절하세요. 변경 사항은 즉시 적용됩니다."
        showSettings={false}
      />

      <div className="flex flex-col gap-6">
        {/* ─── 계정 (로그인/로그아웃) ─── */}
        <AccountSection />

        {/* ─── 글자 크기 ─── */}
        <section className="rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-5 md:p-6">
          <div className="mb-1 flex items-center justify-between">
            <h2 className="text-sm font-bold text-[var(--text)]">글자 크기</h2>
            <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
              {FONT_SIZE_LABELS[fontSize]}
            </span>
          </div>
          <p className="mb-4 text-xs text-[var(--muted)]">
            목록과 상세 화면의 본문 글자 크기를 조절합니다.
          </p>

          <div
            role="radiogroup"
            aria-label="글자 크기"
            className="grid grid-cols-3 gap-2 rounded-2xl border border-[var(--line)] bg-[var(--panel-2)] p-1.5"
          >
            {FONT_SIZE_OPTIONS.map((option) => {
              const active = fontSize === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setFontSize(option.value)}
                  className={`flex flex-col items-center justify-center gap-1.5 rounded-xl py-3 transition-all duration-200 active:scale-95 ${
                    active
                      ? "bg-[var(--accent)] text-[#0a0a12] shadow-[0_2px_14px_var(--accent-glow)]"
                      : "text-[var(--muted)] hover:bg-[var(--panel-3)] hover:text-[var(--text)]"
                  }`}
                >
                  <span
                    className="font-extrabold leading-none"
                    style={{
                      fontSize:
                        option.value === "small" ? 16 : option.value === "normal" ? 20 : 26,
                    }}
                  >
                    {option.preview}
                  </span>
                  <span className="text-[11px] font-semibold">{FONT_SIZE_LABELS[option.value]}</span>
                </button>
              );
            })}
          </div>

          {/* 실시간 미리보기 */}
          <div className="mt-4 rounded-xl border border-[var(--line)] bg-[var(--bg)] p-4">
            <p className="mb-1 text-[10px] font-bold uppercase tracking-wider text-[var(--faint)]">
              미리보기
            </p>
            <p className="text-base font-semibold text-[var(--text)]">실리카겔 단독 공연</p>
            <p className="mt-1 text-sm text-[var(--muted)]">
              롤링홀 · 6월 28일 토 · 오후 7시
            </p>
          </div>
        </section>

        {/* ─── 앱 설치 ─── */}
        <InstallSection />

        {/* ─── 푸시 알림 ─── */}
        <PushSection favorites={favorites} />

        {/* ─── 관심 아티스트 (추가 + 풀에 없으면 자동 추가 요청) ─── */}
        <FavoriteArtistSection
          favorites={favorites}
          addFavorite={addFavorite}
          removeFavorite={removeFavorite}
        />

        {/* ─── 어드민에게 아티스트 추가 요청 (인스타 링크) ─── */}
        <ArtistRequestSection />

        {/* ─── 내가 보낸 추가 요청 상태 (검토중/추가됨/반려) ─── */}
        <MyRequestsSection />

        {/* ─── 숨긴 아티스트 ─── */}
        <ArtistListSection
          title="숨긴 아티스트"
          description="숨긴 아티스트가 출연하는 공연은 홈과 목록에서 보이지 않습니다."
          emptyText="숨긴 아티스트가 없습니다."
          names={hidden}
          onRemove={removeHidden}
        />

        {/* ─── 버전 정보 ─── */}
        <VersionFooter />
      </div>
    </PageShell>
  );
}

function VersionFooter() {
  const buildTime = process.env.NEXT_PUBLIC_BUILD_TIME || "";
  const sha = process.env.NEXT_PUBLIC_BUILD_SHA || "";

  let label = "개발 빌드";
  if (buildTime) {
    const d = new Date(buildTime);
    if (!Number.isNaN(d.getTime())) {
      // KST(UTC+9) 기준 표기
      const kst = new Date(d.getTime() + 9 * 3600 * 1000);
      const pad = (n: number) => String(n).padStart(2, "0");
      label = `${kst.getUTCFullYear()}.${pad(kst.getUTCMonth() + 1)}.${pad(kst.getUTCDate())} ${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}`;
    }
  }

  return (
    <p className="pb-2 pt-1 text-center text-[11px] text-[var(--faint)]">
      라이브클럽맵 · 버전 {label}
      {sha ? ` (${sha})` : ""}
      <br />
      <span className="text-[var(--faint)]">업데이트 후 이 시각이 바뀌면 최신 버전이 적용된 거예요.</span>
    </p>
  );
}

function AccountSection() {
  const { syncState, userEmail, linkWithGoogle, signOutUser } = useTicketbook();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const isLinked = syncState === "linked";
  const native = useIsNativeApp();

  const handleLogin = async () => {
    setBusy(true);
    setMessage("");
    try {
      const result = await linkWithGoogle();
      setMessage(result.message);
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    if (!window.confirm("로그아웃하시겠어요? 이 기기의 기록은 남지만, 다른 기기 동기화는 멈춥니다.")) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await signOutUser();
      setMessage(result.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-5 md:p-6">
      <div className="mb-1 flex items-center justify-between gap-3">
        <h2 className="text-sm font-bold text-[var(--text)]">계정</h2>
        {isLinked && (
          <span className="flex items-center gap-1.5 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
            <span className="live-dot" /> 동기화 중
          </span>
        )}
      </div>
      <p className="mb-4 text-xs text-[var(--muted)]">
        Google로 로그인하면 저장한 공연·관람 기록이 클라우드에 저장돼,
        <strong className="text-[var(--text-secondary)]"> 앱을 지웠다 다시 깔거나 기기를 바꿔도</strong> 그대로 복원됩니다.
      </p>

      {native && !isLinked ? (
        <p className="rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-xs text-[var(--text-secondary)]">
          앱에서는 로그인 없이 <strong className="text-[var(--text)]">이 폰의 개인 기록</strong>으로 저장돼요.
          앱을 지우면 기록도 사라지니 주의하세요.
        </p>
      ) : isLinked ? (
        <div className="flex flex-col gap-3 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-[var(--text)]">Google 계정으로 로그인됨</p>
            {userEmail && <p className="mt-0.5 truncate text-xs text-[var(--muted)]">{userEmail}</p>}
          </div>
          <button
            type="button"
            onClick={handleLogout}
            disabled={busy}
            className="secondary-btn shrink-0 text-xs disabled:opacity-50"
          >
            {busy ? "처리 중..." : "로그아웃"}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={handleLogin}
          disabled={busy}
          className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-br from-[var(--accent)] to-[var(--accent-deep)] px-5 text-sm font-bold text-white transition-all active:scale-[0.98] disabled:opacity-50"
        >
          {busy ? (
            "로그인 중..."
          ) : (
            <>
              <svg width="18" height="18" viewBox="0 0 24 24" style={{ width: 18, height: 18 }}>
                <path fill="#fff" d="M21.35 11.1H12v2.92h5.35c-.23 1.5-1.6 4.4-5.35 4.4-3.22 0-5.85-2.66-5.85-5.94S8.78 6.54 12 6.54c1.83 0 3.06.78 3.76 1.45l2.56-2.47C16.7 3.92 14.57 3 12 3 6.92 3 2.8 7.12 2.8 12.2S6.92 21.4 12 21.4c5.84 0 9.7-4.1 9.7-9.88 0-.66-.07-1.16-.16-1.42z" />
              </svg>
              Google로 로그인
            </>
          )}
        </button>
      )}

      {message && (
        <p className="mt-3 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-xs text-[var(--text-secondary)]">
          {message}
        </p>
      )}

      {(native || isLinked) && <TransferBox native={native} />}
    </section>
  );
}

// 웹(Google 로그인) ↔ 안드로이드 앱 기록 옮기기 — 웹에서 코드 받기, 앱에서 코드 입력 (/api/transfer)
function TransferBox({ native }: { native: boolean }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const call = async (payload: object) => {
    const token = await auth.currentUser?.getIdToken();
    const res = await fetch("/api/transfer", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token || ""}` },
      body: JSON.stringify(payload),
    });
    return (await res.json().catch(() => ({ ok: false, error: "서버 응답 오류" }))) as {
      ok: boolean; code?: string; message?: string; error?: string; expiresInMinutes?: number;
    };
  };

  const handleCreate = async () => {
    setBusy(true);
    setMessage("");
    try {
      const r = await call({ action: "create" });
      if (r.ok && r.code) setCode(r.code);
      else setMessage(r.error || "코드를 만들지 못했어요.");
    } finally {
      setBusy(false);
    }
  };

  const handleClaim = async () => {
    setBusy(true);
    setMessage("");
    try {
      const r = await call({ action: "claim", code });
      setMessage(r.ok ? `${r.message} 잠시 후 새로고침됩니다.` : r.error || "가져오지 못했어요.");
      // 서버가 내 계정에 복사한 기록을 화면에 불러오려면 재시작(동기화)이 필요
      if (r.ok) setTimeout(() => window.location.reload(), 1500);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3.5">
      <p className="text-xs font-semibold text-[var(--text)]">
        {native ? "웹 기록 가져오기" : "안드로이드 앱으로 기록 옮기기"}
      </p>
      <p className="mt-1 text-[11px] leading-relaxed text-[var(--muted)]">
        {native
          ? "웹사이트에서 Google로 로그인 → 설정 → ‘앱으로 기록 옮기기’에서 받은 코드를 입력하세요."
          : "코드를 받아 앱의 설정 → ‘웹 기록 가져오기’에 입력하면 관람 기록·저장 공연·관심 아티스트가 앱으로 복사돼요."}
      </p>
      {native ? (
        <div className="mt-3 flex gap-2">
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8))}
            placeholder="코드 8자리"
            className="min-w-0 flex-1 rounded-xl border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-sm tracking-widest text-[var(--text)]"
          />
          <button
            type="button"
            onClick={handleClaim}
            disabled={busy || code.length !== 8}
            className="primary-btn shrink-0 text-xs disabled:opacity-50"
          >
            {busy ? "가져오는 중..." : "가져오기"}
          </button>
        </div>
      ) : code ? (
        <p className="mt-3 text-center text-2xl font-bold tracking-[0.3em] text-[var(--accent)]">{code}</p>
      ) : (
        <button type="button" onClick={handleCreate} disabled={busy} className="secondary-btn mt-3 text-xs disabled:opacity-50">
          {busy ? "만드는 중..." : "코드 받기 (10분 유효)"}
        </button>
      )}
      {message && <p className="mt-2 text-[11px] text-[var(--text-secondary)]">{message}</p>}
    </div>
  );
}

function InstallSection() {
  const { canInstall, standalone, ios, android, triggerInstall } = useInstall();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const handleInstall = async () => {
    setBusy(true);
    setMessage("");
    try {
      const result = await triggerInstall();
      if (result === "accepted") setMessage("설치를 시작합니다! 홈 화면을 확인해보세요.");
      else if (result === "dismissed") setMessage("설치를 취소했습니다.");
      else
        setMessage(
          "지금은 자동 설치를 쓸 수 없어요. 이미 설치돼 있거나 브라우저가 준비 중일 수 있어요. 아래 수동 방법을 이용해주세요."
        );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-5 md:p-6">
      <h2 className="mb-1 text-sm font-bold text-[var(--text)]">앱으로 설치</h2>
      <p className="mb-3 text-xs text-[var(--muted)]">
        홈 화면에 추가하면 앱처럼 전체화면으로 빠르게 열리고, 푸시 알림도 받을 수 있어요.
      </p>

      {standalone ? (
        <p className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-3 text-xs font-semibold text-[var(--accent-2)]">
          ✓ 이미 앱으로 실행 중입니다.
        </p>
      ) : (
        <>
          {/* 안드로이드: 진짜 앱(APK) 다운로드 — 알림이 크롬 설정·절전에 막히지 않음 */}
          {android && (
            <>
              <a
                href={APK_URL}
                className="mb-3 flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-br from-[var(--accent)] to-[var(--accent-deep)] px-5 text-sm font-bold text-white transition-all active:scale-[0.98]"
              >
                안드로이드 앱 다운로드
              </a>
              <p className="rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-xs text-[var(--text-secondary)]">
                받은 파일을 열고 <strong className="text-[var(--text)]">‘출처를 알 수 없는 앱 허용’</strong>을 켠 뒤 설치하세요.
                플레이 프로텍트 경고가 나오면 <strong className="text-[var(--text)]">‘무시하고 설치’</strong>를 누르면 됩니다.
              </p>
            </>
          )}

          {/* 데스크톱: 네이티브 프롬프트 사용 가능하면 바로 설치 버튼 */}
          {!android && canInstall && (
            <button
              type="button"
              onClick={handleInstall}
              disabled={busy}
              className="mb-3 flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-br from-[var(--accent)] to-[var(--accent-deep)] px-5 text-sm font-bold text-white transition-all active:scale-[0.98] disabled:opacity-50"
            >
              {busy ? "설치 중..." : "지금 앱 설치하기"}
            </button>
          )}

          {/* iOS: 항상 수동 안내 (beforeinstallprompt 미지원) */}
          {android ? null : ios ? (
            <ol className="space-y-2 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-xs text-[var(--text-secondary)]">
              <li>1. Safari 하단의 <strong className="text-[var(--text)]">공유 버튼</strong>(□↑)을 누릅니다.</li>
              <li>2. 메뉴에서 <strong className="text-[var(--text)]">‘홈 화면에 추가’</strong>를 선택합니다.</li>
              <li>3. 우상단 <strong className="text-[var(--text)]">‘추가’</strong>를 누르면 완료!</li>
              <li className="pt-1 text-[var(--muted)]">
                ※ 다시 설치하는 경우, 기존 앱을 삭제한 뒤 <strong className="text-[var(--text-secondary)]">Safari로 직접 접속</strong>해서 추가해야 새 아이콘이 적용돼요.
              </li>
            </ol>
          ) : (
            !canInstall && (
              <p className="rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-xs text-[var(--text-secondary)]">
                자동 설치 버튼이 안 보이면 브라우저 <strong className="text-[var(--text)]">메뉴(⋮) → ‘앱 설치’</strong> 또는
                주소창의 <strong className="text-[var(--text)]">설치 아이콘</strong>을 눌러주세요.
                <br />
                <span className="text-[var(--muted)]">
                  방금 앱을 삭제했다면 브라우저가 잠시 후 다시 설치를 허용해요. 페이지를 새로고침하거나 잠깐 뒤 다시 시도해보세요.
                </span>
              </p>
            )
          )}

          {message && (
            <p className="mt-3 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-xs text-[var(--text-secondary)]">
              {message}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function PushSection({ favorites }: { favorites: string[] }) {
  const [supported, setSupported] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [permission, setPermission] = useState<string>("default");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    setSupported(isPushSupported());
    const perm = getPermission();
    setPermission(perm);
    // 권한이 허용 상태이고 토큰이 있을 때만 '켜짐'으로 — 상태 불일치(나갔다 오면 바뀜) 방지
    setEnabled(!!getStoredToken() && perm === "granted");
  }, []);

  // 앱: 알림 설정 화면에서 켜고 돌아오면 자동으로 다시 등록(설정 화면을 또 열지는 않음)
  useEffect(() => {
    const onVisible = async () => {
      if (document.visibilityState !== "visible" || !isNativeApp() || getStoredToken()) return;
      const result = await enablePush(favorites.map(normalizeArtistKey), { openSettingsIfOff: false });
      if (result.ok) {
        setPermission("granted");
        setEnabled(true);
        setMessage(result.message);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [favorites]);

  const handleToggle = async () => {
    if (busy) return; // 처리 중 중복 클릭 방지 (랙·깜빡임 방지)
    setBusy(true);
    try {
      if (enabled) {
        setMessage("알림을 끄는 중...");
        await disablePush();
        setEnabled(false);
        setMessage("알림을 껐습니다.");
      } else {
        setMessage("알림을 설정하는 중... (권한 허용을 눌러주세요)");
        const keys = favorites.map(normalizeArtistKey);
        const result = await enablePush(keys);
        const nowPerm = getPermission();
        setPermission(nowPerm);
        setEnabled(!!getStoredToken() && nowPerm === "granted");
        setMessage(result.message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-5 md:p-6">
      <div className="mb-1 flex items-center justify-between gap-3">
        <h2 className="text-sm font-bold text-[var(--text)]">새 공연 알림</h2>
        {supported ? (
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-busy={busy}
            disabled={busy || permission === "denied"}
            onClick={handleToggle}
            className={`relative h-6 w-11 shrink-0 rounded-full p-0.5 transition-colors duration-300 disabled:cursor-wait ${
              enabled ? "bg-[var(--accent)]" : "bg-[var(--panel-3)]"
            }`}
          >
            <span
              className={`flex h-5 w-5 items-center justify-center rounded-full bg-white shadow transition-transform duration-300 ${
                enabled ? "translate-x-5" : "translate-x-0"
              }`}
            >
              {busy && (
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-[var(--panel-3)] border-t-[var(--accent)]" />
              )}
            </span>
          </button>
        ) : null}
      </div>
      <p className="mb-3 text-xs text-[var(--muted)]">
        관심 아티스트의 새 공연이 등록되면 브라우저 푸시 알림으로 알려드립니다.
      </p>

      {!supported && (
        <p className="rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-xs text-[var(--muted)]">
          이 브라우저/기기는 웹 푸시를 지원하지 않습니다. <br />
          iPhone은 Safari에서 <strong className="text-[var(--text-secondary)]">공유 → 홈 화면에 추가</strong> 후 앱처럼 열면 알림을 받을 수 있어요.
        </p>
      )}

      {supported && permission === "denied" && (
        <p className="rounded-xl border border-[var(--danger)]/30 bg-[var(--danger)]/5 px-4 py-3 text-xs text-[var(--danger)]">
          알림이 차단되어 있습니다. 브라우저 주소창의 자물쇠 → 알림 허용으로 변경한 뒤 다시 시도해주세요.
        </p>
      )}

      {message && (
        <p className="mt-1 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-xs text-[var(--text-secondary)]">
          {message}
        </p>
      )}

      {supported && enabled && favorites.length === 0 && (
        <p className="mt-3 text-[11px] text-[var(--muted)]">
          아직 관심 아티스트가 없어요. 공연 상세에서 ★ 관심 등록을 하면 그 아티스트의 새 공연 알림을 받습니다.
        </p>
      )}

      {supported && enabled && (
        <p className="mt-3 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3 text-[11px] leading-relaxed text-[var(--muted)]">
          📱 <strong className="text-[var(--text-secondary)]">안드로이드</strong>에서 앱을 닫아도 알림을 제때 받으려면,
          휴대폰 <strong className="text-[var(--text-secondary)]">설정 → 배터리</strong>에서 이 앱(또는 브라우저)을{" "}
          <strong className="text-[var(--text-secondary)]">‘제한 없음’</strong>으로 바꿔주세요. 배터리 최적화가 켜져 있으면
          백그라운드 알림이 지연되거나 오지 않을 수 있어요. <br />
          홈 화면에 추가해 앱으로 열면 ‘사이트 알림’이 아니라 <strong className="text-[var(--text-secondary)]">앱 알림</strong>으로 표시됩니다.
        </p>
      )}
    </section>
  );
}

// 관심 아티스트 추가 — 이름으로 등록.
// 등록한 아티스트가 현재 수집된 공연 풀에 없으면, 자동으로 어드민 "추가 요청"까지 함께 보냅니다.
function FavoriteArtistSection({
  favorites,
  addFavorite,
  removeFavorite,
}: {
  favorites: string[];
  addFavorite: (name: string) => void;
  removeFavorite: (name: string) => void;
}) {
  const { keys, ready } = useKnownArtistKeys();
  const [name, setName] = useState("");
  const [igUrl, setIgUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [ok, setOk] = useState(false);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || busy) return;

    setBusy(true);
    setMessage("");
    try {
      addFavorite(trimmed);

      // 현재 공연 풀에 있으면 요청 불필요. 로딩 전/불명확하면 안전하게 요청을 보냄.
      const inPool = ready && keys.has(normalizeArtistKey(trimmed));
      const ig = igUrl.trim();
      if (inPool) {
        setOk(true);
        setMessage(`‘${trimmed}’ 관심 등록 완료! 새 공연이 올라오면 알림을 받을 수 있어요.`);
      } else {
        const result = await submitArtistRequest({ instagramUrl: ig, artistName: trimmed });
        setOk(result.ok);
        setMessage(
          !result.ok
            ? `관심 등록은 됐지만 추가 요청 전송에 실패했어요: ${result.message}`
            : ig
              ? `‘${trimmed}’ 관심 등록 완료! 인스타를 받아서 하루 안에 공연을 모아 알림을 보내드릴게요.`
              : `‘${trimmed}’ 관심 등록 완료! 아직 앱에 공연 정보가 없어 추가 요청을 보냈어요. (인스타 주소를 함께 넣으면 더 빨리 자동 수집돼요)`
        );
      }
      setName("");
      setIgUrl("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-5 md:p-6">
      <div className="mb-1 flex items-center justify-between">
        <h2 className="text-sm font-bold text-[var(--text)]">관심 아티스트</h2>
        <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
          {favorites.length}
        </span>
      </div>
      <p className="mb-4 text-xs text-[var(--muted)]">
        보고 싶은 아티스트를 추가하면 새 공연 알림을 받고, 홈의 ‘관심 아티스트’ 필터로 모아볼 수 있어요.
        아직 앱에 없는 아티스트면 추가 요청이 함께 접수됩니다.
      </p>

      <form onSubmit={handleAdd} className="mb-4 flex flex-col gap-2">
        <div className="flex gap-2">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="아티스트 이름 (예: 실리카겔)"
            maxLength={100}
            aria-label="관심 아티스트 이름"
            className="h-11 min-w-0 flex-1 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 text-sm text-[var(--text)] placeholder:text-[var(--faint)] focus:border-[var(--accent-border)] focus:outline-none"
          />
          <button
            type="submit"
            disabled={busy || !name.trim()}
            className="h-11 shrink-0 whitespace-nowrap rounded-xl bg-[var(--accent)] px-4 text-sm font-bold text-[#0a0a12] transition-all active:scale-95 disabled:opacity-40"
          >
            {busy ? "추가 중..." : "추가"}
          </button>
        </div>
        <input
          type="text"
          value={igUrl}
          onChange={(e) => setIgUrl(e.target.value)}
          placeholder="(선택) 이 아티스트 인스타 주소나 @아이디 — 넣으면 공연을 자동 수집해요"
          maxLength={500}
          inputMode="url"
          autoCapitalize="none"
          aria-label="아티스트 인스타그램 주소 (선택)"
          className="h-10 min-w-0 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 text-xs text-[var(--text)] placeholder:text-[var(--faint)] focus:border-[var(--accent-border)] focus:outline-none"
        />
      </form>

      {message && (
        <p
          className={`mb-4 rounded-xl border px-4 py-3 text-xs ${
            ok
              ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-2)]"
              : "border-[var(--line)] bg-[var(--panel-2)] text-[var(--text-secondary)]"
          }`}
        >
          {message}
        </p>
      )}

      {favorites.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--line)] bg-[var(--panel-2)] px-4 py-5 text-center text-xs text-[var(--muted)]">
          아직 관심 아티스트가 없습니다. 위에 이름을 입력해 추가하거나, 공연 상세 화면에서 ★ 관심 등록해보세요.
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {favorites.map((favorite) => (
            <span
              key={favorite}
              className="flex items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-2)]"
            >
              {favorite}
              <button
                type="button"
                onClick={() => removeFavorite(favorite)}
                aria-label={`${favorite} 제거`}
                className="flex h-4 w-4 items-center justify-center rounded-full text-current opacity-60 transition-opacity hover:opacity-100"
              >
                <svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} style={{ width: 11, height: 11 }}>
                  <path strokeLinecap="round" d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}

// 어드민에게 "이 아티스트 공연도 크롤링해줘" 요청 — 인스타 링크/아이디로 접수.
// 검토 후 source_accounts에 등록되면 cron이 해당 아티스트 공연을 자동 수집합니다.
function ArtistRequestSection() {
  const [link, setLink] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [ok, setOk] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!link.trim() && !name.trim()) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await submitArtistRequest({ instagramUrl: link, artistName: name });
      setOk(result.ok);
      setMessage(result.message);
      if (result.ok) {
        setLink("");
        setName("");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-5 md:p-6">
      <h2 className="mb-1 text-sm font-bold text-[var(--text)]">찾는 아티스트가 없나요?</h2>
      <p className="mb-4 text-xs text-[var(--muted)]">
        보고 싶은 아티스트의 인스타그램 링크(또는 아이디)를 보내주시면, 검토 후 공연 자동 수집 대상에 추가할게요.
      </p>

      <form onSubmit={handleSubmit} className="flex flex-col gap-2">
        <input
          type="text"
          value={link}
          onChange={(e) => setLink(e.target.value)}
          placeholder="인스타그램 링크 또는 @아이디"
          maxLength={500}
          aria-label="인스타그램 링크 또는 아이디"
          className="h-11 w-full rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 text-sm text-[var(--text)] placeholder:text-[var(--faint)] focus:border-[var(--accent-border)] focus:outline-none"
        />
        <div className="flex gap-2">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="아티스트 이름 (선택)"
            maxLength={100}
            aria-label="아티스트 이름 (선택)"
            className="h-11 min-w-0 flex-1 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 text-sm text-[var(--text)] placeholder:text-[var(--faint)] focus:border-[var(--accent-border)] focus:outline-none"
          />
          <button
            type="submit"
            disabled={busy || (!link.trim() && !name.trim())}
            className="h-11 shrink-0 whitespace-nowrap rounded-xl bg-[var(--accent)] px-4 text-sm font-bold text-[#0a0a12] transition-all active:scale-95 disabled:opacity-40"
          >
            {busy ? "전송 중..." : "요청 보내기"}
          </button>
        </div>
      </form>

      {message && (
        <p
          className={`mt-3 rounded-xl border px-4 py-3 text-xs ${
            ok
              ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-2)]"
              : "border-[var(--line)] bg-[var(--panel-2)] text-[var(--text-secondary)]"
          }`}
        >
          {message}
        </p>
      )}
    </section>
  );
}

// 내가 보낸 아티스트 추가 요청의 처리 상태를 보여줍니다 (검토 중 / 추가됨 / 반려).
// 승인되면 여기 '추가됨'으로 바뀌고, 푸시 알림도 함께 받습니다.
const REQUEST_STATUS_META: Record<
  MyArtistRequest["status"],
  { label: string; className: string }
> = {
  pending: { label: "검토 중", className: "bg-[var(--panel-3)] text-[var(--muted)]" },
  approved: { label: "추가됨 ✓", className: "bg-[var(--accent-soft)] text-[var(--accent)]" },
  rejected: { label: "반려", className: "bg-[var(--panel-3)] text-[var(--muted)]" },
};

function MyRequestsSection() {
  const { requests, ready } = useMyArtistRequests();

  // 요청이 하나도 없으면 섹션 자체를 숨겨 화면을 깔끔하게 유지
  if (!ready || requests.length === 0) return null;

  const approvedCount = requests.filter((r) => r.status === "approved").length;

  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-5 md:p-6">
      <div className="mb-1 flex items-center justify-between">
        <h2 className="text-sm font-bold text-[var(--text)]">내 추가 요청</h2>
        <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
          {requests.length}
        </span>
      </div>
      <p className="mb-4 text-xs text-[var(--muted)]">
        {approvedCount > 0
          ? "요청하신 아티스트가 추가됐어요! 관심 등록하면 새 공연 알림을 받을 수 있어요."
          : "보낸 요청의 처리 상태예요. 승인되면 ‘추가됨’으로 바뀌고 알림을 보내드려요."}
      </p>

      <div className="flex flex-col gap-2">
        {requests.map((req) => {
          const meta = REQUEST_STATUS_META[req.status] ?? REQUEST_STATUS_META.pending;
          const label = req.artistName || (req.accountName ? `@${req.accountName}` : "요청한 아티스트");
          return (
            <div
              key={req.id}
              className="flex items-center justify-between gap-3 rounded-xl border border-[var(--line)] bg-[var(--panel-2)] px-4 py-3"
            >
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold text-[var(--text)]">{label}</p>
                {req.accountName && req.artistName ? (
                  <p className="truncate text-[11px] text-[var(--muted)]">@{req.accountName}</p>
                ) : null}
              </div>
              <span
                className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold ${meta.className}`}
              >
                {meta.label}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ArtistListSection({
  title,
  description,
  emptyText,
  names,
  accent = false,
  onRemove,
}: {
  title: string;
  description: string;
  emptyText: string;
  names: string[];
  accent?: boolean;
  onRemove: (name: string) => void;
}) {
  return (
    <section className="rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-5 md:p-6">
      <div className="mb-1 flex items-center justify-between">
        <h2 className="text-sm font-bold text-[var(--text)]">{title}</h2>
        <span
          className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${
            accent ? "bg-[var(--accent-soft)] text-[var(--accent)]" : "bg-[var(--panel-2)] text-[var(--muted)]"
          }`}
        >
          {names.length}
        </span>
      </div>
      <p className="mb-4 text-xs text-[var(--muted)]">{description}</p>

      {names.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--line)] bg-[var(--panel-2)] px-4 py-5 text-center text-xs text-[var(--muted)]">
          {emptyText}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {names.map((name) => (
            <span
              key={name}
              className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold ${
                accent
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-2)]"
                  : "border-[var(--line)] bg-[var(--panel-2)] text-[var(--text-secondary)]"
              }`}
            >
              {name}
              <button
                type="button"
                onClick={() => onRemove(name)}
                aria-label={`${name} 제거`}
                className="flex h-4 w-4 items-center justify-center rounded-full text-current opacity-60 transition-opacity hover:opacity-100"
              >
                <svg width={11} height={11} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} style={{ width: 11, height: 11 }}>
                  <path strokeLinecap="round" d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
