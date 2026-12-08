/**
 * vr-core.ts — the parts of the VR launcher that can be tested without VS Code.
 *
 * The extension does not embed AuraVR yet: it starts `vr/scripts/serve.mjs`
 * with the workspace's database, which is exactly what a human would type by
 * hand. This file holds the decisions — where the VR folder is, what arguments
 * to pass, and how to read the server's banner — so `vr-server.ts` only deals
 * with processes and notifications.
 */
import { join } from 'path';

/** Where the AuraVR folder was found, and why. */
export interface VrRoot {
    root: string;
    source: 'setting' | 'extension';
}

/**
 * The explicit setting wins; otherwise the `vr/` folder shipped next to the
 * extension (a checkout of this repository). Returns null when neither has the
 * server script — the caller says so instead of spawning nothing.
 */
export function pickVrRoot(
    settingPath: string | undefined,
    extensionRoot: string,
    exists: (candidate: string) => boolean,
): VrRoot | null {
    const fromSetting = (settingPath || '').trim();
    if (fromSetting && exists(fromSetting)) return { root: fromSetting, source: 'setting' };
    if (exists(extensionRoot)) return { root: extensionRoot, source: 'extension' };
    return null;
}

/**
 * Arguments for `node <root>/scripts/serve.mjs`, the banner-printing wrapper.
 * `production` serves the built client from `dist/`: no Vite, no file watcher
 * — what an extension-launched server wants, since nobody is editing AuraVR.
 */
export function serveArgs(
    root: string,
    options: { dbPath: string; port: number; production?: boolean },
): string[] {
    return [
        join(root, 'scripts', 'serve.mjs'),
        '--db', options.dbPath,
        '--port', String(options.port),
        ...(options.production ? ['--prod'] : []),
    ];
}

/**
 * The environment handed to the wrapper. `ELECTRON_RUN_AS_NODE` matters: in an
 * extension host `process.execPath` is the VS Code binary, and without it the
 * child would try to open a window instead of running Node.
 */
export function serveEnv(
    base: NodeJS.ProcessEnv,
    options: { dbPath: string; port: number; tls: boolean },
): NodeJS.ProcessEnv {
    return {
        ...base,
        ELECTRON_RUN_AS_NODE: '1',
        AURAVR_DB: options.dbPath,
        AURAVR_PORT: String(options.port),
        ...(options.tls ? { AURAVR_TLS: '1' } : {}),
    };
}

/**
 * `adb shell am start -a android.intent.action.VIEW -d <url>` opens the address
 * in Quest Browser from the desktop. It is the one reliable way in: Quest
 * Browser has no QR reader, and typing an IP on a virtual keyboard is what
 * people give up on.
 */
export function adbOpenArgs(url: string): string[] {
    return ['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url];
}

/** The same command, as the user would type it. */
export function adbOpenCommand(url: string): string {
    return `adb ${adbOpenArgs(url).join(' ')}`;
}

/** What `adb` says when nothing is plugged in — worth translating. */
export function adbFailureMessage(stderr: string): string {
    if (/no devices|no emulators|device offline|unauthorized/i.test(stderr)) {
        return (
            'Aucun casque sur adb.\n' +
            'Branchez le Quest en USB, acceptez « Autoriser le débogage USB » ' +
            '(⚙️ Paramètres → Système → Développeur), puis réessayez.'
        );
    }
    if (/command not found|ENOENT|spawn adb/i.test(stderr)) {
        return 'adb est introuvable : installez les Android platform-tools, ou tapez l\'adresse à la main.';
    }
    return stderr.trim() || 'adb a échoué.';
}

/** What the server's own banner told us. */
export interface ServeBanner {
    /** `https://192.168.1.42:8443 …` — the addresses to type in the headset. */
    headset: string[];
    /** The loopback address the server listens on. */
    local: string | null;
    /** A line that says the start failed (preflight ✗, unreadable database). */
    failure: string | null;
}

const URL_RE = /https?:\/\/[^\s,;]+/g;

/**
 * Reads one chunk of the wrapper's output. Stateless on purpose: the caller
 * pipes line by line, and a chunk that matches nothing is simply ignored.
 */
export function parseServeOutput(chunk: string): ServeBanner {
    const banner: ServeBanner = { headset: [], local: null, failure: null };

    const headsetLine = chunk.match(/headset\s+(.+)/i);
    if (headsetLine) {
        for (const url of headsetLine[1].match(URL_RE) || []) {
            if (!banner.headset.includes(url)) banner.headset.push(url);
        }
    }

    const readyLine = chunk.match(/AuraVR ready\s+(https?:\/\/\S+)/i);
    if (readyLine) banner.local = readyLine[1].replace(/[.,;]+$/, '');

    const failureLine = chunk
        .split('\n')
        .find((line) => /✗/.test(line) || /cannot read .*graph\.db/i.test(line) || /Démarrage annulé/i.test(line));
    if (failureLine && !banner.local) banner.failure = failureLine.trim();

    return banner;
}

/**
 * `serve.mjs` runs the server through `tsx`, so a checkout without
 * `npm install` fails with MODULE_NOT_FOUND three lines into the start. This is
 * the exact file it needs — checking it is cheaper than parsing that stack.
 */
export function hasVrDependencies(root: string, exists: (candidate: string) => boolean): boolean {
    return exists(join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'));
}

/** The message shown when `vr/node_modules` is missing, with the fix. */
export function missingDependenciesMessage(root: string): string {
    return (
        `AuraVR n'a pas ses dépendances : ${join(root, 'node_modules')} est absent.\n` +
        '« Installer maintenant » lance « npm install » dans ce dossier (une fois).'
    );
}

/**
 * The message shown when the database is missing: it names the file and the
 * command that writes it, rather than "VR server failed".
 */
export function missingDatabaseMessage(dbPath: string, windowTitle: string): string {
    return (
        `Aucune base Aura pour « ${windowTitle} » : ${dbPath} n'existe pas.\n` +
        'Lancez « Aura: Refresh Analysis » (ou ouvrez le panneau Aura) puis réessayez.'
    );
}

/** The message shown when the AuraVR folder cannot be found. */
export function missingVrRootMessage(extensionRoot: string): string {
    return (
        'AuraVR est introuvable.\n' +
        `Attendu ici : ${extensionRoot} (le dossier vr/ du dépôt), ou renseignez ` +
        '« auraVisualizer.vrServerPath » avec un dossier contenant scripts/serve.mjs.'
    );
}
