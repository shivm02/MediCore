import './globals.css';
import { Providers } from './providers';

export const metadata = {
  title: 'MediCore — Hospital Operations Platform',
  description: 'Synthetic clinical operations, scheduling, and audit-aware care management.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="bg-slate-50 text-slate-900 antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
