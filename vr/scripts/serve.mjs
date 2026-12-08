#!/usr/bin/env node
/**
 * One command to get a headset-ready server.
 *
 *   npm run vr                     dev + HTTPS on the LAN (the recommended path)
 *   npm run vr -- --prod           built assets from dist/
 *   npm run vr -- --tunnel         also set up the adb reverse (http://localhost)
 *   npm run vr -- --no-tls         plain HTTP behind the adb tunnel only
 *   npm run vr -- --port 8444 --db /path/.aura/graph.db
 *
 * Preflight (port, openssl, firewall, LAN address), then the server, then a banner that says
 * exactly what to type in the headset. Ctrl-C stops everything.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const flag = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--')
    ? args[index + 1]
    : fallback;
};

const port = Number(flag('--port', process.env.AURAVR_PORT ?? '8443'));
const tls = !has('--no-tls');
const production = has('--prod');
const wantTunnel = has('--tunnel') || !tls;
const dbPath = flag('--db', process.env.AURAVR_DB ?? process.env.AURA_DB_PATH ?? null);

let problems = 0;
const ok = (message) => console.log(`  ✓ ${message}`);
const warn = (message) => console.log(`  ! ${message}`);
const fail = (message, hint) => {
  problems += 1;
  console.log(`  ✗ ${message}`);
  if (hint) console.log(`    → ${hint}`);
};

function lanAddresses() {
  const addresses = [];
  for (const entry of Object.values(os.networkInterfaces()).flat()) {
    if (entry && entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
  }
  return addresses;
}

const portFree = () =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '0.0.0.0');
  });

const portOpen = () =>
  new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(400, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });

/** null when firewalld is not in charge. */
function firewallAllows(port) {
  const state = spawnSync('firewall-cmd', ['--state'], { encoding: 'utf8' });
  if (state.error || state.status !== 0) return null;
  const query = spawnSync('firewall-cmd', [`--query-port=${port}/tcp`], { encoding: 'utf8' });
  if (query.error || query.status !== 0) return false;
  return query.stdout.trim() === 'yes';
}

function adbReady() {
  const version = spawnSync('adb', ['version'], { encoding: 'utf8' });
  if (version.error) return { installed: false, devices: [] };
  const list = spawnSync('adb', ['devices'], { encoding: 'utf8' });
  const devices = (list.stdout ?? '')
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2 && parts[1] === 'device')
    .map((parts) => parts[0]);
  return { installed: true, devices };
}

console.log(`\nAuraVR · démarrage (${production ? 'production' : 'développement'}, ${tls ? 'HTTPS' : 'HTTP'}, port ${port})\n`);

// --- préflight -------------------------------------------------------------------------

if (await portOpen()) {
  fail(
    `le port ${port} est déjà occupé`,
    `un autre AuraVR tourne peut-être : ss -ltnp | grep ${port}  ·  ou choisis --port 8444`,
  );
}

if (tls && !existsSync(path.join(root, '.auravr', 'tls', 'cert.pem'))) {
  const openssl = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (openssl.error) {
    fail('openssl est absent', 'installe openssl, ou lance avec --no-tls et npm run tunnel');
  } else {
    ok(`openssl ${openssl.stdout.trim().split(' ')[1] ?? ''} (certificat à générer)`);
  }
} else if (tls) {
  ok('certificat .auravr/tls/cert.pem présent');
}

const addresses = lanAddresses();
if (tls) {
  if (addresses.length === 0) {
    fail('aucune adresse IPv4 sur le réseau local', 'le casque ne pourra pas joindre le serveur');
  } else {
    ok(`adresse LAN ${addresses.join(', ')}`);
  }
  const allowed = firewallAllows(port);
  if (allowed === false) {
    fail(
      `firewalld bloque le port ${port} (la cause d'ERR_ADDRESS_UNREACHABLE)`,
      `ouvre-le une fois : sudo firewall-cmd --permanent --add-port=${port}/tcp && sudo firewall-cmd --reload`,
    );
  } else if (allowed === true) {
    ok(`firewalld autorise ${port}/tcp`);
  }
}

const adb = adbReady();
if (wantTunnel) {
  if (!adb.installed) {
    fail('adb introuvable, tunnel impossible', 'lance plutôt sans --no-tls (HTTPS sur le LAN)');
  } else if (adb.devices.length === 0) {
    fail('aucun casque autorisé sur adb', 'branche le câble et accepte « Autoriser le débogage USB »');
  } else {
    ok(`casque adb : ${adb.devices.join(', ')}`);
  }
} else if (adb.devices.length > 0) {
  ok(`casque adb : ${adb.devices.join(', ')} (tunnel inutile en HTTPS)`);
}

if (production && !existsSync(path.join(root, 'dist', 'index.html'))) {
  fail('dist/ est absent', 'lance npm run build avant --prod');
}

if (problems > 0) {
  console.log('\nDémarrage annulé — corrige les lignes ✗ ci-dessus.\n');
  process.exit(1);
}

// --- serveur ---------------------------------------------------------------------------

const env = {
  ...process.env,
  AURAVR_PORT: String(port),
  ...(tls ? { AURAVR_TLS: '1' } : {}),
  ...(production ? { NODE_ENV: 'production' } : {}),
  ...(dbPath ? { AURAVR_DB: dbPath } : {}),
};

const tsxArgs = production ? ['server/index.ts'] : ['watch', 'server/index.ts'];
const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const child = spawn(process.execPath, [tsx, ...tsxArgs], {
  cwd: root,
  env,
  stdio: ['ignore', 'inherit', 'inherit'],
});

let stopping = false;
const shutdown = (signal = 'SIGTERM') => {
  if (stopping) return;
  stopping = true;
  child.kill(signal);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

child.on('exit', (code) => {
  if (!stopping) {
    console.log(`\nLe serveur s'est arrêté (code ${code ?? 0}).`);
    process.exit(code ?? 1);
  }
  process.exit(0);
});

/** Waits for the socket to accept before printing instructions. */
async function waitUntilListening(timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await portOpen()) return true;
    if (child.exitCode !== null) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

if (await waitUntilListening()) {
  if (wantTunnel) {
    console.log('');
    spawnSync(process.execPath, [path.join(root, 'scripts', 'tunnel.mjs'), '--port', String(port)], {
      stdio: 'inherit',
      cwd: root,
    });
  }

  const scheme = tls ? 'https' : 'http';
  console.log('  ─────────────────────────────────────────────');
  if (tls) {
    console.log('  Dans le casque (Quest Browser) :');
    for (const address of addresses) console.log(`    ${scheme}://${address}:${port}`);
    console.log('    → « Avancé » → « Continuer vers … (non sécurisé) » → ENTER VR');
  } else {
    console.log(`  Dans le casque : ${scheme}://localhost:${port}  (via le tunnel adb)`);
  }
  if (tls && adb.devices.length > 0) {
    console.log(`  Repli adb disponible : ${scheme}://localhost:${port}`);
  }
  console.log('  ─────────────────────────────────────────────');
  console.log('  Ctrl-C pour tout arrêter.\n');
}
