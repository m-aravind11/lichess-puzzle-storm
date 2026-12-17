import type { IncomingMessage } from 'node:http';
import { loadEnv, type Plugin, defineConfig } from 'vite';

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  return new Request(`http://${req.headers.host}${req.url}`, {
    method: req.method,
    headers,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
}

function devApi(): Plugin {
  return {
    name: 'dev-api',
    configureServer(server) {
      Object.assign(process.env, loadEnv(server.config.mode, process.cwd(), ''));
      server.middlewares.use((req, _res, next) => {
        if (/^\/s\/[^/]+\/?(\?|$)/.test(req.url ?? '')) req.url = '/play.html';
        next();
      });
      server.middlewares.use(async (req, res, next) => {
        if (!/^\/(api|admin)\//.test(req.url ?? '')) return next();
        try {
          const { handle } = await server.ssrLoadModule('/server/dev.ts');
          const response: Response = await handle(await toRequest(req));
          res.statusCode = response.status;
          response.headers.forEach((v, k) => res.setHeader(k, v));
          res.end(Buffer.from(await response.arrayBuffer()));
        } catch (e) {
          next(e);
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [devApi()],
  build: { rolldownOptions: { input: { home: 'index.html', play: 'play.html', admin: 'admin.html' } } },
});
