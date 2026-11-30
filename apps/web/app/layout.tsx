import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = {
  title: 'Omni Reader — Read & listen',
  description:
    'Your books, your voice. An EPUB, PDF and article reader with synchronized narration and local TTS.',
  icons: { icon: '/favicon.svg' },
};
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
