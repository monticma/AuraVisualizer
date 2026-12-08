#!/usr/bin/env node
/**
 * Opens (and verifies) the adb reverse tunnel the headset needs.
 *
 * An adb reverse dies on every USB unplug, Wi-Fi drop or headset reboot; running this again
 * is the fix, and every failure mode prints what to do instead of an adb exit code.
 *
 *   npm run tunnel                    # use the connected device
 *   npm run tunnel -- --wifi 192.168.1.42
 *   npm run tunnel -- --serial 1WMHH... --port 8443
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';

const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const port = Number(flag('--port', process.env.AURAVR_PORT ?? '8443'));
const wifiHost = flag('--wifi');
let wantedSerial = flag('--serial');

let failed = false;
const ok = (message) => console.log(`  ✓ ${message}`);
const warn = (message) => console.log(`  ! ${message}`);
const fail = (message, hint) => {
  failed = true;
  console.log(`  ✗ ${message}`);
  if (hint) console.log(`    → ${hint}`);
};

const sleep = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function adb(extra, { quiet = false, timeout = 20_000 } = {}) {
  const prefix = wantedSerial ? ['-s', wantedSerial] : [];
  // adb tcpip restarts adbd and can wait forever for the device to come back: always bound it.
  const result = spawnSync('adb', [...prefix, ...extra], { encoding: 'utf8', timeout });
  if (result.error?.code === 'ENOENT') return { missing: true, status: 127, stdout: '', stderr: '' };
  const stdout = (result.stdout ?? '').trim();
  const stderr = (result.stderr ?? '').trim();
  const timedOut = result.signal === 'SIGTERM' || result.error?.code === 'ETIMEDOUT';
  if (!quiet && stderr) console.log(stderr);
  return { status: result.status ?? (timedOut ? 124 : 0), stdout, stderr, timedOut };
}

function parseDevices() {
  const result = adb(['devices', '-l'], { quiet: true });
  if (result.missing) return [];
  const devices = [];
  for (const line of result.stdout.split('\n').slice(1)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [serial, state, ...rest] = trimmed.split(/\s+/);
    const model = rest.find((entry) => entry.startsWith('model:'))?.slice(6) ?? '';
    devices.push({ serial, state, model: model.replace(/_/g, ' ') });
  }
  return devices;
}

/**
 * What the kernel sees for vendor 2833 (Meta). null when sysfs is unreadable.
 * `interfaces: 0` means the headset configured no USB function at all: charge-only mode.
 */
function usbHeadset() {
  let entries;
  try {
    entries = readdirSync('/sys/bus/usb/devices');
  } catch {
    return null;
  }
  const read = (path) => {
    try {
      return readFileSync(`/sys/bus/usb/devices/${path}`, 'utf8').trim();
    } catch {
      return '';
    }
  };
  for (const name of entries) {
    if (name.includes(':')) continue;
    if (read(`${name}/idVendor`) !== '2833') continue;
    const interfaces = entries
      .filter((entry) => entry.startsWith(`${name}:`))
      .map((entry) => ({
        cls: read(`${entry}/bInterfaceClass`),
        sub: read(`${entry}/bInterfaceSubClass`),
        proto: read(`${entry}/bInterfaceProtocol`),
      }));
    return {
      name,
      product: read(`${name}/idProduct`),
      // "1-6.2" means port 6 of the bus, then port 2 of a hub.
      behindHub: (name.split('-')[1] ?? '').includes('.'),
      interfaces: interfaces.length,
      // sysfs reports interface descriptors in hex: ADB is ff/2a/01, MTP is class 06.
      hasAdb: interfaces.some((i) => i.cls === 'ff' && i.sub === '2a' && i.proto === '01'),
      hasMtp: interfaces.some((i) => i.cls === '06'),
      // Meta Link transports: XRSP (0x8a), Crosswind (0x8b), Highwind (0x8c).
      link: interfaces.some((i) => i.cls === 'ff' && ['8a', '8b', '8c'].includes(i.sub)),
      map: interfaces.map((i) => `${i.cls}/${i.sub}/${i.proto}`).join(' '),
    };
  }
  return null;
}

function portIsOpen() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

console.log(`\nAuraVR · tunnel adb (port ${port})\n`);

const probe = adb(['version'], { quiet: true });
if (probe.missing) {
  fail(
    'adb introuvable',
    'installe les platform-tools : https://developer.android.com/tools/releases/platform-tools',
  );
  console.log(`
    Sans root, dans ~/.local :
      mkdir -p ~/.local/share/android-platform-tools ~/.local/bin
      curl -L -o /tmp/pt.zip https://dl.google.com/android/repository/platform-tools-latest-linux.zip
      unzip -q /tmp/pt.zip -d ~/.local/share/android-platform-tools
      ln -sf ~/.local/share/android-platform-tools/platform-tools/adb ~/.local/bin/adb

    Accès USB sans root (règles udev Oculus) :
      sudo zypper install android-udev-rules
`);
  process.exit(1);
}
ok(probe.stdout.split('\n')[1] ?? 'adb disponible');

if (!(await portIsOpen())) {
  fail(
    `rien n'écoute sur 127.0.0.1:${port}`,
    'lance le serveur dans un autre terminal : npm run dev',
  );
}

if (wifiHost) {
  console.log(`  · passage en Wi-Fi sur ${wifiHost}`);
  const tcpip = adb(['tcpip', '5555'], { quiet: true, timeout: 8000 });
  if (/restarting in TCP mode/i.test(tcpip.stdout)) ok('adbd écoute en TCP sur 5555');
  else if (!tcpip.timedOut) warn(`adb tcpip : ${tcpip.stdout || tcpip.stderr || 'sans réponse'}`);
  sleep(3500);

  const target = `${wifiHost}:5555`;
  const connected = adb(['connect', target], { quiet: true });
  if (/failed to authenticate/i.test(connected.stdout + connected.stderr)) {
    fail(
      `connexion à ${target} refusée : clé non autorisée`,
      'mets le casque et accepte « Autoriser le débogage USB » (coche « Toujours autoriser »), puis relance',
    );
  } else if (!/connected to/i.test(connected.stdout)) {
    fail(
      `connexion Wi-Fi impossible : ${connected.stdout || connected.stderr}`,
      `le casque est-il sur le même réseau ? vérifie son IP (Paramètres → Wi-Fi) et que le câble est encore branché pendant le passage en TCP`,
    );
  } else {
    ok(`connecté à ${target}`);
    wantedSerial = target;
  }
}

const devices = parseDevices();
if (devices.length === 0) {
  const usb = usbHeadset();
  if (usb === null) {
    fail(
      "le casque n'apparaît pas sur le bus USB",
      'câble de charge seule, port ou hub : essaie un câble USB-A → USB-C de données, en direct sur le PC',
    );
  } else if (usb.interfaces === 0 && usb.behindHub) {
    fail(
      `le casque (${usb.name}) est derrière un hub et le noyau a refusé sa configuration`,
      "courant insuffisant : « rejected 1 configuration due to insufficient available bus power »",
    );
    console.log(`    → branche-le en direct sur un port arrière de la carte mère (pas de hub, pas de rallonge)
      vérifie ensuite : sudo dmesg | tail -20   (la ligne « insufficient available bus power » doit disparaître)
      un hub alimenté par secteur convient aussi ; un hub bus-powered, non`);
  } else if (usb.interfaces === 0) {
    fail(
      'le casque est branché mais en mode charge seule',
      'aucune interface USB exposée (bConfigurationValue vide) : Linux ne peut rien voir tant que le casque ne bascule pas',
    );
    console.log(`    → mets le casque, garde-le déverrouillé, et accepte le dialogue
      « Autoriser l'accès aux données » / « Autoriser le débogage USB » (coche « Toujours autoriser »)
      s'il n'apparaît pas : redémarre le casque après activation du mode développeur, puis rebranche
      vérifie aussi que le port fournit assez de courant : sudo dmesg | tail -20`);
  } else if (usb.link) {
    fail(
      'le casque est encore en mode Link, pas en mode ADB',
      `interfaces exposées : ${usb.map} — aucune ADB (ff/2a/01), aucune MTP (06/01/01)`,
    );
    console.log(`    → débranche, redémarre le casque, mets-le et déverrouille-le, puis rebranche
      désactive dans Link tout ce qui concerne la connexion USB/Link avant de rebrancher
      accepte le dialogue « Autoriser l'accès aux données » puis « Autoriser le débogage USB »`);
  } else if (!usb.hasAdb && usb.hasMtp) {
    fail(
      'le casque expose MTP mais pas ADB',
      'mode développeur non actif côté casque',
    );
    console.log(`    → active le mode développeur dans l'app Meta Horizon (Appareils → Paramètres du développeur),
      redémarre le casque, rebranche, puis accepte « Autoriser le débogage USB »`);
  } else {
    fail(
      'le casque expose des interfaces USB, mais adb ne le voit pas',
      `interfaces exposées : ${usb.map} · adb=${usb.hasAdb ? 'présente' : 'absente'} mtp=${usb.hasMtp ? 'présente' : 'absente'}`,
    );
    console.log(`    → adb kill-server && adb devices
      puis vérifie qu'aucun autre outil n'occupe le port 5037 (ss -ltnp | grep 5037)
      règles udev : sudo zypper install android-udev-rules`);
  }
} else {
  for (const device of devices) {
    const label = `${device.model || 'appareil'} (${device.serial})`;
    if (device.state === 'device') ok(`prêt : ${label}`);
    else if (device.state === 'unauthorized') {
      fail(
        `${label} non autorisé`,
        'mets le casque et accepte « Autoriser le débogage USB » (coche « Toujours autoriser »)',
      );
    } else if (device.state === 'offline') {
      fail(`${label} hors ligne`, 'débranche/rebranche le câble, ou : adb kill-server && adb devices');
    } else {
      fail(`${label} en état « ${device.state} »`, 'adb kill-server puis adb devices');
    }
  }
}

if (!failed) {
  // The USB and Wi-Fi transports of the same headset each carry their own reverse: set it on
  // every ready transport, so unplugging the cable leaves a working tunnel behind.
  const targets = devices.filter((device) => device.state === 'device');
  for (const target of targets) {
    const previous = wantedSerial;
    wantedSerial = target.serial;
    const reverse = adb(['reverse', `tcp:${port}`, `tcp:${port}`], { quiet: true });
    const list = adb(['reverse', '--list'], { quiet: true }).stdout;
    wantedSerial = previous;
    const where = target.serial.includes(':') ? 'Wi-Fi' : 'USB';
    if (reverse.status !== 0 || /error/i.test(reverse.stdout + reverse.stderr)) {
      fail(
        `adb reverse a échoué (${where}) : ${(reverse.stderr || reverse.stdout || 'raison inconnue').split('\n')[0]}`,
        'vérifie que le casque est en mode développeur et autorisé',
      );
    } else if (list.includes(`tcp:${port}`)) {
      ok(`reverse ${where} : tcp:${port} → tcp:${port}`);
    } else {
      fail(
        `le reverse ${where} a disparu juste après sa création`,
        'réessaie après avoir débranché/rebranché',
      );
    }
  }
}

console.log(
  failed
    ? '\nTunnel incomplet — corrige les lignes ✗ ci-dessus.\n'
    : `\nOuvre http://localhost:${port} dans le navigateur du casque, puis « ENTER VR ».
Le tunnel meurt à chaque débranchement, perte Wi-Fi ou redémarrage : relance npm run tunnel.\n`,
);
process.exit(failed ? 1 : 0);
