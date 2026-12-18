import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Luxe Series | แผ่นผนังตกแต่งพรีเมียม HPVC กันน้ำ 100%',
  description:
    'Luxe Series จาก Wallcraft Thailand แผ่นผนังตกแต่งภายในระดับพรีเมียม แกนกลาง HPVC ผสม Aviation Fiber แข็งแรง กันน้ำ กันปลวก และทนรอยขีดข่วน',
  alternates: {
    canonical: '/series/luxe',
  },
  openGraph: {
    title: 'Luxe Series | Wallcraft Thailand',
    description:
      'แผ่นผนังตกแต่งระดับพรีเมียม HPVC กันน้ำ 100% แข็งแรง คงรูปสวยหรู',
    url: 'https://www.wallcraftthailand.com/series/luxe',
  },
};

export default function LuxeSeriesLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
