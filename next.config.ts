import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.chesscomfiles.com",
      },
    ],
  },
  outputFileTracingIncludes: {
    "/api/snapshot": ["./public/data/ssaabbbbii/**/*"],
  },
};

export default nextConfig;
