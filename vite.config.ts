import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// /login and /admin are a separately built dashboard in public/admin.
// Vite's SPA fallback would otherwise serve the Digital Twin index.html.
function serveAdminDashboard(): Plugin {
  const rewriteAdminEntry = (url: string | undefined): string | undefined => {
    if (!url) return url
    const [pathname, search = ''] = url.split('?')
    const isAdminAsset = pathname.startsWith('/admin/') && /\.[a-zA-Z0-9]+$/.test(pathname)
    if (isAdminAsset) return url
    if (pathname === '/login' || pathname === '/login/' || pathname === '/admin' || pathname.startsWith('/admin/')) {
      return `/admin/index.html${search ? `?${search}` : ''}`
    }
    return url
  }

  const attach = (server: { middlewares: { use: (fn: (req: { url?: string }, res: unknown, next: () => void) => void) => void } }) => {
    server.middlewares.use((req, _res, next) => {
      req.url = rewriteAdminEntry(req.url)
      next()
    })
  }

  return {
    name: 'serve-admin-dashboard',
    configureServer: attach,
    configurePreviewServer: attach,
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), serveAdminDashboard()],
  optimizeDeps: {
    // @arcgis/core is deep-imported one module at a time, so any new import pulls
    // a dependency Vite has not pre-bundled and triggers a re-optimize. On Windows
    // that rename of node_modules/.vite/deps regularly fails with EBUSY, which
    // then serves 504s for every ArcGIS module until the cache is cleared by hand.
    // The package already ships ESM, so it is served unbundled instead.
    exclude: ['@arcgis/core'],
  },
  build: {
    sourcemap: true,
  },
  css: {
    devSourcemap: true,
  },
  server: {
    // Off Vite's default 5173 to stay clear of other local apps. strictPort makes a
    // clash fail loudly: left to increment, the server quietly moves to 5174 or
    // 5175 and every script pointed at this port silently tests nothing.
    port: 5180,
    strictPort: true,
    host: true,
  },
})
