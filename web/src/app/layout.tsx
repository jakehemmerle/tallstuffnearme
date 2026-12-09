import type { Metadata } from "next";
import localFont from "next/font/local";
import { preload } from "react-dom";
import { CARTO_POSITRON, DEFAULT_CENTER, DEFAULT_ZOOM } from "@/lib/constants";
import { prefetchBasemap } from "@/lib/basemap-prefetch";
import "./globals.css";

const inter = localFont({
  src: "./fonts/InterVariable-latin.woff2",
  weight: "400 700",
  style: "normal",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Tall Shit Near Me",
  description: "Explore FAA-registered tall obstacles on an interactive map",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // MapLibre requests the basemap style only once the map exists, after every
  // script has run; fetching it from the document overlaps that wait.
  // MapLibre fetches without credentials, which crossOrigin "anonymous" matches.
  preload(CARTO_POSITRON, { as: "fetch", crossOrigin: "anonymous" });
  return (
    <html lang="en">
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(${prefetchBasemap})(${JSON.stringify(CARTO_POSITRON)},[${DEFAULT_CENTER.longitude},${DEFAULT_CENTER.latitude}],${DEFAULT_ZOOM})`,
          }}
        />
      </head>
      <body className={inter.className}>{children}</body>
    </html>
  );
}
