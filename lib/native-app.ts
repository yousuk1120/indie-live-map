// 안드로이드 앱(android-app/, Capacitor APK) 안에서 열렸는가 — 앱이 주입하는 브리지가 동기로 알려줌.
// 의존성 없는 작은 모듈이라 레이아웃(설치 배너)에서 불러도 Firebase 번들을 끌고 오지 않습니다.
export function isNativeApp(): boolean {
  if (typeof window === "undefined") return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return !!cap?.isNativePlatform?.();
}
