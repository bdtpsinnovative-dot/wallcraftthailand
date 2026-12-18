import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Craft Stone Series | หินตกแต่งผนัง แผ่นหินยืดหยุ่น Eco Clay น้ำหนักเบา',
  description:
    'Craft Stone Series จาก Wallcraft Thailand แผ่นหินตกแต่งผนัง Eco Clay น้ำหนักเบา ยืดหยุ่น ดัดโค้งได้ ทนแดด ทนฝน ติดตั้งได้ทั้งภายในและภายนอกอาคาร',
  alternates: {
    canonical: '/series/craft-stone',
  },
  openGraph: {
    title: 'Craft Stone Series | Wallcraft Thailand',
    description:
      'หินตกแต่งผนัง Eco Clay น้ำหนักเบา ยืดหยุ่น ติดตั้งง่ายทั้งภายในและภายนอก',
    url: 'https://www.wallcraftthailand.com/series/craft-stone',
  },
};

export default function CraftStoneLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
