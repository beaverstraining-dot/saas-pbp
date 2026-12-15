import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import vercelApp from '../api/index.ts';
import { app as exportedApp, createApp, isVercelRuntime } from '../server.ts';

async function withServer(
  expressApp: ReturnType<typeof createApp>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(expressApp);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) {
    previous.set(key, process.env[key]);
    const val = overrides[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  try {
    await fn();
  } finally {
    for (const [key, val] of previous.entries()) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  }
}

test('express: exports createApp, default app, and Vercel api/index entrypoint without starting listener', () => {
  assert.equal(typeof createApp, 'function');
  assert.equal(typeof exportedApp, 'function');
  assert.equal(vercelApp, exportedApp);
});

test('api/config & missing env guard: reports missing Supabase env vars safely without leaking secrets', async () => {
  const app = createApp();
  await withEnv(
    {
      SUPABASE_URL: undefined,
      VITE_SUPABASE_URL: undefined,
      SUPABASE_ANON_KEY: undefined,
      VITE_SUPABASE_ANON_KEY: undefined,
      SUPABASE_SERVICE_ROLE_KEY: undefined,
    },
    async () => {
      await withServer(app, async (baseUrl) => {
        const cfgRes = await fetch(`${baseUrl}/api/config`);
        assert.equal(cfgRes.status, 200);
        const cfg = (await cfgRes.json()) as {
          configured: boolean;
          authConfigured: boolean;
          url: string;
          anonKey: string;
          projectId: string;
          missingEnvVars: string[];
        };
        assert.equal(cfg.configured, false);
        assert.equal(cfg.authConfigured, false);
        assert.deepEqual(cfg.missingEnvVars, [
          'SUPABASE_URL',
          'SUPABASE_ANON_KEY',
          'SUPABASE_SERVICE_ROLE_KEY',
        ]);

        // Protected API routes must fail explicitly with 503 when Supabase env vars are missing
        const meRes = await fetch(`${baseUrl}/api/auth/me`);
        assert.equal(meRes.status, 503);
        const meJson = (await meRes.json()) as { error: string };
        assert.match(meJson.error, /Variáveis ausentes/i);

        const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
        assert.equal(bootRes.status, 503);
      });
    },
  );
});

test('api/config: returns public URL and anon key when configured and never exposes service role key', async () => {
  const app = createApp();
  const fakeServiceSecret = 'service-role-secret-never-expose';
  await withEnv(
    {
      SUPABASE_URL: 'https://leawgsvecfrhttsdmiyc.supabase.co',
      SUPABASE_ANON_KEY: 'public-anon-key-example',
      SUPABASE_SERVICE_ROLE_KEY: fakeServiceSecret,
    },
    async () => {
      await withServer(app, async (baseUrl) => {
        const res = await fetch(`${baseUrl}/api/config`);
        assert.equal(res.status, 200);
        const rawText = await res.text();
        assert.equal(rawText.includes(fakeServiceSecret), false);

        const json = JSON.parse(rawText) as {
          configured: boolean;
          authConfigured: boolean;
          url: string;
          anonKey: string;
          projectId: string;
          missingEnvVars: string[];
        };
        assert.equal(json.configured, true);
        assert.equal(json.authConfigured, true);
        assert.equal(json.url, 'https://leawgsvecfrhttsdmiyc.supabase.co');
        assert.equal(json.anonKey, 'public-anon-key-example');
        assert.equal(json.projectId, 'leawgsvecfrhttsdmiyc');
        assert.deepEqual(json.missingEnvVars, []);
      });
    },
  );
});

test('routing & SPA fallback: /api/* stays JSON (404 on unknown API) while browser routes fall back to index.html', async () => {
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'rotabrevet-dist-'));
  try {
    fs.writeFileSync(
      path.join(tmpDist, 'index.html'),
      '<!doctype html><html><body><div id="root">SPA</div></body></html>',
      'utf8',
    );
    fs.mkdirSync(path.join(tmpDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(tmpDist, 'assets', 'app.js'), 'console.log("ok");', 'utf8');

    const app = createApp({ enableStaticFallback: true, distDir: tmpDist });

    await withServer(app, async (baseUrl) => {
      // 1. Existing API route returns JSON
      const apiCfg = await fetch(`${baseUrl}/api/config`);
      assert.equal(apiCfg.status, 200);
      assert.match(apiCfg.headers.get('content-type') || '', /application\/json/);

      // 2. Unknown /api/* route MUST return JSON 404 (never index.html)
      const apiUnknown = await fetch(`${baseUrl}/api/rota-inexistente`);
      assert.equal(apiUnknown.status, 404);
      assert.match(apiUnknown.headers.get('content-type') || '', /application\/json/);
      const errJson = (await apiUnknown.json()) as { error: string };
      assert.equal(errJson.error, 'Rota de API não encontrada.');

      // 3. Root and nested React SPA routes return index.html
      const rootRes = await fetch(`${baseUrl}/`);
      assert.equal(rootRes.status, 200);
      assert.match(await rootRes.text(), /<div id="root">SPA<\/div>/);

      const deepRes = await fetch(`${baseUrl}/eventos/brm-200/resultados`);
      assert.equal(deepRes.status, 200);
      assert.match(await deepRes.text(), /<div id="root">SPA<\/div>/);

      // 4. Static asset resolves directly
      const assetRes = await fetch(`${baseUrl}/assets/app.js`);
      assert.equal(assetRes.status, 200);
      assert.match(await assetRes.text(), /console\.log\("ok"\)/);

      // 5. CORS preflight on /api/*
      const preflight = await fetch(`${baseUrl}/api/config`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:3000' },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');
    });
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
});

test('vercel deployment config: vite base="/", Node 24 engine, vercel.json rewrites, no GitHub Pages workflow', () => {
  const root = process.cwd();
  const viteConfig = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8');
  assert.match(viteConfig, /base:\s*['"]\/['"]/);

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    engines?: { node?: string };
  };
  assert.equal(pkg.engines?.node, '24.x');

  const vercelJson = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8')) as {
    buildCommand?: string;
    outputDirectory?: string;
    rewrites?: Array<{ source: string; destination: string }>;
  };
  assert.equal(vercelJson.buildCommand, 'npm run build');
  assert.equal(vercelJson.outputDirectory, 'dist');
  assert.deepEqual(vercelJson.rewrites, [
    { source: '/api/(.*)', destination: '/api' },
    { source: '/((?!api/).*)', destination: '/index.html' },
  ]);

  assert.equal(fs.existsSync(path.join(root, 'api', 'index.ts')), true);
  assert.equal(
    fs.existsSync(path.join(root, '.github', 'workflows', 'deploy-pages.yml')),
    false,
  );
  assert.equal(typeof isVercelRuntime(), 'boolean');
});
