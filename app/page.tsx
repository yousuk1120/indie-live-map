import type { Metadata } from "next";
import { fetchEvents } from "@/lib/fetch-events";
import PageShell from "./components/page-shell";
import HomeView from "./components/home-view";

// 5분 ISR (달력/지도와 동일). 0이면 방문마다 공연 전체를 다시 읽어 Firestore 무료 읽기 한도(5만/일)를 소진함.
export const revalidate = 300;

export const metadata: Metadata = {
  title: "라이브클럽맵 | 인디 공연 일정",
  description: "인디씬 라이브 공연 일정을 한눈에 — 라이브클럽맵 (Live Club Map)",
};

export default async function HomePage() {
  const { events, loadError } = await fetchEvents();

  return (
    <PageShell>
      <HomeView initialEvents={events} loadError={loadError} />
    </PageShell>
  );
}
