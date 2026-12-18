import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Studio Q&A | ถาม-ตอบการติดตั้งและดูแลรักษาผนังตกแต่ง Wallcraft',
  description:
    'รวมคำถามที่พบบ่อยเกี่ยวกับวัสดุตกแต่งผนัง MCM, Craft Stone, Luxe และ Essential Series การติดตั้งภายนอก การทำความสะอาด และปูนกาวที่ใช้',
  alternates: {
    canonical: '/support/studio-qa',
  },
};

const FAQ_SCHEMA = {
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: [
    {
      '@type': 'Question',
      name: 'วัสดุ MCM คืออะไร?',
      acceptedAnswer: {
        '@type': 'Answer',
        text: 'MCM (Modified Clay Material) คือวัสดุตกแต่งผนังนวัตกรรมใหม่ที่สกัดจากแร่ธาตุธรรมชาติ มีความยืดหยุ่น น้ำหนักเบา และทนทานสูง',
      },
    },
    {
      '@type': 'Question',
      name: 'สามารถติดตั้งภายนอกอาคารได้หรือไม่?',
      acceptedAnswer: {
        '@type': 'Answer',
        text: 'ได้ครับ วัสดุของเราทนต่อรังสี UV และทุกสภาพอากาศ ไม่ซีดจางและไม่กรอบแตก',
      },
    },
    {
      '@type': 'Question',
      name: 'วิธีทำความสะอาดที่ถูกต้องคืออะไร?',
      acceptedAnswer: {
        '@type': 'Answer',
        text: 'สามารถใช้ผ้าชุบน้ำหมาดๆ เช็ดทำความสะอาดได้ปกติ เนื่องจากผิวหน้ามีชั้น UV Coating ป้องกันคราบฝังลึก',
      },
    },
    {
      '@type': 'Question',
      name: 'การติดตั้งต้องใช้ช่างเฉพาะทางไหม?',
      acceptedAnswer: {
        '@type': 'Answer',
        text: 'ช่างติดตั้งกระเบื้องหรือช่างผนังทั่วไปสามารถติดตั้งได้ง่ายครับ โดยใช้ปูนกาวชนิดพิเศษจากทางเรา',
      },
    },
  ],
};

export default function StudioQALayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(FAQ_SCHEMA) }}
      />
      {children}
    </>
  );
}
