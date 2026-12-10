/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The dashboard talks to the API on the server, so the API address is a
  // deployment concern rather than something baked into the browser bundle.
  env: {},
};

export default nextConfig;
