import type { Metadata, Viewport } from "next";
import { Poppins, Public_Sans } from "next/font/google";
import "./globals.css";

const body = Public_Sans({ subsets: ["latin"], variable: "--font-public-sans", display: "swap" });
const heading = Poppins({ subsets: ["latin"], weight: ["500", "600", "700"], variable: "--font-poppins", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Northgate RIS", template: "%s · Northgate RIS" },
  description: "Radiology Information System — scheduling, reporting, peer review and quality assurance (demonstration).",
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#0B0B0F", colorScheme: "light" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-IN" className={`${body.variable} ${heading.variable}`}>
      <body>{children}</body>
    </html>
  );
}
