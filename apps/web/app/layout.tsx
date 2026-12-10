import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: 'RestorePoint',
  description: 'Backup and restore control plane',
};

const links = [
  { href: '/', label: 'Overview' },
  { href: '/instances', label: 'Instances' },
  { href: '/restores', label: 'Restores' },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen">
        <header className="border-b border-line bg-panel">
          <nav className="mx-auto flex max-w-6xl items-center gap-6 px-6 py-4">
            <span className="font-semibold tracking-tight">RestorePoint</span>
            {links.map((link) => (
              <Link key={link.href} href={link.href} className="text-sm text-muted hover:text-ink">
                {link.label}
              </Link>
            ))}
          </nav>
        </header>
        <main className="mx-auto max-w-6xl px-6 py-8">{children}</main>
      </body>
    </html>
  );
}
