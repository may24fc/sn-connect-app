import path from 'node:path';
import type { NextConfig } from 'next';

// Suppress the url.parse() deprecation warning from Supabase/PostgREST internals (DEP0169)
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'DeprecationWarning' && warning.message.includes('url.parse()')) return;
  console.warn(warning);
});

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR || '.next',
  transpilePackages: ['@hr-portal/ui', '@hr-portal/database', '@hr-portal/ai'],
  // mammoth and jszip run in the .docx child process (src/lib/docx/docx-extract-worker.cjs), which
  // Node loads from node_modules at runtime. Kept external so the routes' traces ship both packages.
  serverExternalPackages: ['googleapis', 'pdfkit', 'mammoth', 'jszip'],
  outputFileTracingRoot: path.join(__dirname, '../../'),
  // The worker file is forked by path at runtime, which output file tracing cannot see. Every
  // route that reads a .docx (directly or through an Inngest function) must be listed here.
  outputFileTracingIncludes: {
    '/api/ai/sources/upload': ['./src/lib/docx/docx-extract-worker.cjs'],
    '/api/applications/bulk-import': ['./src/lib/docx/docx-extract-worker.cjs'],
    '/api/inngest': ['./src/lib/docx/docx-extract-worker.cjs'],
  },
  async redirects() {
    return [
      {
        source: '/admin/probation',
        destination: '/admin/employee-management',
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          {
            key: 'X-DNS-Prefetch-Control',
            value: 'on',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
