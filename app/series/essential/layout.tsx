import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Essential Series | ผนัง 3D ระแนงตกแต่งผนัง ซ่อนไฟ LED เยื่อไผ่ธรรมชาติ',
  description:
    'Essential Series จาก Wallcraft Thailand แผ่นผนังตกแต่งลายไม้และผนัง 3D ผลิตจาก Eco Bamboo Composite รองรับงาน Flat, 3D Wall และซ่อนไฟ LED',
  alternates: {
    canonical: '/series/essential',
  },
  openGraph: {
    title: 'Essential Series | Wallcraft Thailand',
    description:
      'แผ่นผนังตกแต่ง Eco Bamboo Composite ครอบคลุม Flat, 3D Wall และผนังซ่อนไฟ LED',
    url: 'https://www.wallcraftthailand.com/series/essential',
  },
};

export default function EssentialSeriesLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
