import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import compression from 'compression';
import { createApi } from './api.ts';
import { SnapshotDb } from './db.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const dbPath =
  process.env.AURAVR_DB ?? process.env.AURA_DB_PATH ?? path.join(process.cwd(), '.aura', 'graph.db');
// Deliberately not PORT/HOST: those are commonly exported by shells and tooling.
const port = Number(process.env.AURAVR_PORT ?? 8443);
/**
 * WebXR needs a secure context. Two ways in: `adb reverse` to `http://localhost` on the
 * headset, or TLS on the LAN (AURAVR_TLS=1) where the headset opens the machine's IP.
 * The TLS path survives the headset sleeping and needs no adb at all.
 */
const tls = /^(1|true|yes|on)$/i.test(process.env.AURAVR_TLS ?? '');
const host = process.env.AURAVR_HOST ?? (tls ? '0.0.0.0' : '127.0.0.1');
const isProduction = process.env.NODE_ENV === 'production';

let db: SnapshotDb;
try {
  db = await SnapshotDb.open(dbPath);
} catch (error) {
  console.error(`\nAuraVR: cannot read ${dbPath}\n  ${(error as Error).message}`);
  console.error('  Run an Aura analysis on a repository, or set AURAVR_DB to an existing .aura/graph.db.\n');
  process.exit(1);
}

const meta = db.meta();
if (meta.counts.files === 0) {
  console.warn(`AuraVR: ${dbPath} contains no files — run an Aura analysis first.`);
}

function lanAddresses(): string[] {
  const addresses: string[] = [];
  for (const entry of Object.values(os.networkInterfaces()).flat()) {
    if (entry && entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
  }
  return addresses;
}

/** Self-signed certificate, SAN covering localhost and every LAN address of the machine. */
function ensureCertificate(): { key: Buffer; cert: Buffer } {
  const dir = path.join(root, '.auravr', 'tls');
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  if (existsSync(keyPath) && existsSync(certPath)) {
    return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  }
  mkdirSync(dir, { recursive: true });
  const san = ['DNS:localhost', 'IP:127.0.0.1', ...lanAddresses().map((ip) => `IP:${ip}`)].join(',');
  try {
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '825',
        '-keyout', keyPath, '-out', certPath,
        '-subj', '/CN=auravr.local',
        '-addext', `subjectAltName=${san}`,
      ],
      { stdio: 'pipe' },
    );
  } catch (error) {
    console.error(`\nAuraVR: openssl n'a pas pu générer le certificat (${(error as Error).message}).`);
    console.error('  Installe openssl, ou utilise le tunnel adb : npm run tunnel\n');
    process.exit(1);
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

const app = express();
app.use(compression());
app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
app.use('/api', createApi(db));

let closeVite: (() => Promise<void>) | null = null;

// The server is created first: in dev, Vite attaches its HMR websocket to it.
const server: Server = tls ? createHttpsServer(ensureCertificate(), app) : createHttpServer(app);

if (isProduction) {
  const dist = path.join(root, 'dist');
  app.use(express.static(dist));
  app.use((_req, res) => {
    res.sendFile(path.join(dist, 'index.html'));
  });
} else {
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: path.join(root, 'vite.config.ts'),
    // Attach Vite's websocket to our own server: one port, and it works over HTTPS too.
    server: { middlewareMode: true, ws: { server: server as unknown as import('node:http').Server } },
    appType: 'spa',
  });
  app.use(vite.middlewares as unknown as express.RequestHandler);
  closeVite = () => vite.close();
}

server.listen(port, host, () => {
  const scheme = tls ? 'https' : 'http';
  console.log(`\nAuraVR ready  ${scheme}://localhost:${port}`);
  console.log(`  db       ${db.dbPath}`);
  console.log(
    `  content  ${meta.projectName} · ${meta.counts.files} files · ${meta.counts.edges} edges`,
  );
  if (tls) {
    console.log(
      '  headset  ' + lanAddresses().map((ip) => `${scheme}://${ip}:${port}`).join('  ·  '),
    );
    console.log("           certificat auto-signé : accepter l'avertissement dans Quest Browser.\n");
  } else {
    console.log(`  headset  adb reverse tcp:${port} tcp:${port}  →  ${scheme}://localhost:${port}`);
    console.log('           (ou AURAVR_TLS=1 npm run dev pour servir en HTTPS sur le LAN)\n');
  }
});

const shutdown = async () => {
  server.close();
  await closeVite?.();
  db.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
