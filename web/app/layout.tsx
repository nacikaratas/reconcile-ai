import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'reconcile-ai',
  description: 'Bank reconciliation with tiered matching and a human review queue',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
