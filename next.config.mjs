import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  eslint: {
    // Skip ESLint in production builds when devDependencies are omitted
    ignoreDuringBuilds: process.env.NODE_ENV === 'production',
  },
  devIndicators: {
    position: 'bottom-right',
  },
  images: {
    unoptimized: true,
  },
  transpilePackages: ['socket.io-client', 'engine.io-client', 'socket.io-parser'],
  async headers() {
    const isDevelopment = process.env.NODE_ENV === 'development';
    const productionUrl = process.env.NEXT_PUBLIC_SOCKET_SERVER_URL;

    let productionConnectSrc = '';
    if (productionUrl && !isDevelopment) {
      try {
        const url = new URL(productionUrl);
        const wsProtocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${wsProtocol}//${url.host}`;
        productionConnectSrc = ` ${wsUrl} ${productionUrl}`;
      } catch {
        console.warn('Invalid NEXT_PUBLIC_SOCKET_SERVER_URL for CSP:', productionUrl);
      }
    }

    const cspDirectives = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com",
      "script-src-elem 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
      "style-src 'self' 'unsafe-inline' https://gail.wharton.upenn.edu",
      "style-src-attr 'unsafe-inline'",
      "font-src 'self' data: https://gail.wharton.upenn.edu",
      "img-src 'self' data: blob:",
      `connect-src 'self' https://api.openai.com${productionConnectSrc}${isDevelopment ? ' ws://localhost:* wss://localhost:* http://localhost:*' : ''}`,
      "media-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "frame-src 'none'",
      "worker-src 'self' blob: data:",
      "manifest-src 'self'",
    ].join('; ');

    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: cspDirectives,
          },
          {
            key: 'X-DNS-Prefetch-Control',
            value: 'on',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'X-Frame-Options',
            value: 'SAMEORIGIN',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(self), microphone=(self), geolocation=()',
          },
        ],
      },
    ];
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        'fs/promises': false,
        net: false,
        tls: false,
        dns: false,
        child_process: false,
        module: false,
        worker_threads: false,
      };
    }

    // Handle external packages that need Node.js environment
    config.externals = [
      ...(config.externals || []),
      function ({ request }, callback) {
        if (request && request.includes('socket-server')) {
          return callback(null, 'commonjs ' + request);
        }
        if (
          isServer &&
          request &&
          (request === '@google/genai' ||
            request.startsWith('@google/genai/') ||
            request === 'ws' ||
            request === 'google-auth-library' ||
            request === 'zod' ||
            request === 'zod-to-json-schema')
        ) {
          return callback(null, 'commonjs ' + request);
        }
        callback();
      },
    ];

    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      '.js': ['.js', '.ts', '.tsx', '.jsx'],
    };

    config.resolve.alias = {
      ...config.resolve?.alias,
      '~/methods': path.resolve(__dirname, 'node_modules/khroma/dist/methods'),
    };

    return config;
  },
};

export default nextConfig;
