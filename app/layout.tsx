import type { Metadata } from 'next';
import { Plus_Jakarta_Sans, DM_Sans, JetBrains_Mono } from 'next/font/google';
import './globals.css';

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['500', '600', '700'],
  variable: '--font-jakarta',
  display: 'swap',
});

const dmSans = DM_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-dm-sans',
  display: 'swap',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-jetbrains',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'SwarnaRate — India Gold & Silver Bullion Seller Tracker',
  description:
    'Real-time Indian gold and silver bullion price comparison across 24K/22K/18K/14K gold and 999/925 silver, MCX futures, and live seller scraper logs with 3% GST breakdown.',
  openGraph: {
    title: 'SwarnaRate — India Gold & Silver Bullion Seller Tracker',
    description:
      'Real-time Indian gold and silver bullion price comparison across 24K/22K/18K/14K gold and 999/925 silver, MCX futures, and live seller scraper logs with 3% GST breakdown.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'SwarnaRate — India Gold & Silver Bullion Seller Tracker',
    description:
      'Real-time Indian gold and silver bullion price comparison across 24K/22K/18K/14K gold and 999/925 silver, MCX futures, and live seller scraper logs with 3% GST breakdown.',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${plusJakarta.variable} ${dmSans.variable} ${jetbrainsMono.variable}`}
      suppressHydrationWarning
    >
      <body
        className="bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 antialiased selection:bg-amber-500/20 selection:text-amber-900 dark:selection:text-amber-200"
        suppressHydrationWarning
      >
        {children}
      </body>
    </html>
  );
}
