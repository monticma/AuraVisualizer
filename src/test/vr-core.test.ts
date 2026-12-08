import { describe, it, expect } from 'vitest';
import { join } from 'path';
import {
    adbFailureMessage,
    adbOpenArgs,
    adbOpenCommand,
    hasVrDependencies,
    missingDatabaseMessage,
    missingDependenciesMessage,
    missingVrRootMessage,
    parseServeOutput,
    pickVrRoot,
    serveArgs,
    serveEnv,
} from '../vr/vr-core';

const existsIn = (known: string[]) => (candidate: string) => known.includes(candidate);

describe('VR launcher — where the server lives', () => {
    it('prefers the explicit setting', () => {
        const picked = pickVrRoot('/opt/auravr', '/ext/vr', existsIn(['/opt/auravr', '/ext/vr']));
        expect(picked).toEqual({ root: '/opt/auravr', source: 'setting' });
    });

    it('falls back to the vr/ folder beside the extension', () => {
        const picked = pickVrRoot('', '/ext/vr', existsIn(['/ext/vr']));
        expect(picked).toEqual({ root: '/ext/vr', source: 'extension' });
    });

    it('ignores a setting that points nowhere', () => {
        const picked = pickVrRoot('/gone', '/ext/vr', existsIn(['/ext/vr']));
        expect(picked).toEqual({ root: '/ext/vr', source: 'extension' });
    });

    it('returns null when neither exists', () => {
        expect(pickVrRoot('/gone', '/ext/vr', existsIn([]))).toBeNull();
    });

    it('trims a setting padded with spaces', () => {
        const picked = pickVrRoot('  /opt/auravr  ', '/ext/vr', existsIn(['/opt/auravr']));
        expect(picked?.root).toBe('/opt/auravr');
    });
});

describe('VR launcher — the command line', () => {
    it('runs the banner-printing wrapper with this database and port', () => {
        const args = serveArgs('/ext/vr', { dbPath: '/repo/.aura/graph.db', port: 8444 });
        expect(args).toEqual(['/ext/vr/scripts/serve.mjs', '--db', '/repo/.aura/graph.db', '--port', '8444']);
    });

    it('asks for built assets when dist/ is there', () => {
        const args = serveArgs('/ext/vr', { dbPath: '/db', port: 8443, production: true });
        expect(args).toContain('--prod');
        expect(args[args.length - 1]).toBe('--prod');
    });

    it('hands the child a Node runtime, the database, the port and TLS', () => {
        const env = serveEnv({ PATH: '/bin' }, { dbPath: '/repo/.aura/graph.db', port: 8443, tls: true });
        expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
        expect(env.AURAVR_DB).toBe('/repo/.aura/graph.db');
        expect(env.AURAVR_PORT).toBe('8443');
        expect(env.AURAVR_TLS).toBe('1');
        expect(env.PATH).toBe('/bin');
    });

    it('leaves TLS off when asked to', () => {
        const env = serveEnv({}, { dbPath: '/db', port: 9000, tls: false });
        expect(env.AURAVR_TLS).toBeUndefined();
    });
});

describe('VR launcher — reading the banner', () => {
    it('finds the loopback address on the ready line', () => {
        const banner = parseServeOutput('AuraVR ready  https://localhost:8443\n');
        expect(banner.local).toBe('https://localhost:8443');
        expect(banner.failure).toBeNull();
    });

    it('finds every LAN address the headset can use', () => {
        const banner = parseServeOutput(
            '  headset  https://192.168.1.42:8443  ·  https://10.0.0.5:8443\n',
        );
        expect(banner.headset).toEqual(['https://192.168.1.42:8443', 'https://10.0.0.5:8443']);
    });

    it('does not repeat a URL seen twice', () => {
        const banner = parseServeOutput('  headset  https://192.168.1.42:8443  ·  https://192.168.1.42:8443\n');
        expect(banner.headset).toEqual(['https://192.168.1.42:8443']);
    });

    it('reports a preflight failure', () => {
        const banner = parseServeOutput('  ✗ le port 8443 est déjà occupé\n    → choisis --port 8444\n');
        expect(banner.failure).toContain('occupé');
        expect(banner.headset).toEqual([]);
    });

    it('reports an unreadable database', () => {
        const banner = parseServeOutput('AuraVR: cannot read /repo/.aura/graph.db\n');
        expect(banner.failure).toContain('graph.db');
    });

    it('ignores lines that say nothing', () => {
        const banner = parseServeOutput('  ✓ openssl 3.0.13 (certificat à générer)\n');
        expect(banner).toEqual({ headset: [], local: null, failure: null });
    });
});

describe('VR launcher — dependencies', () => {
    it('looks for the file serve.mjs actually runs', () => {
        const tsx = join('/ext/vr', 'node_modules', 'tsx', 'dist', 'cli.mjs');
        expect(hasVrDependencies('/ext/vr', (candidate) => candidate === tsx)).toBe(true);
        expect(hasVrDependencies('/ext/vr', () => false)).toBe(false);
    });

    it('names the missing folder and the command that fills it', () => {
        const message = missingDependenciesMessage('/ext/vr');
        expect(message).toContain(join('/ext/vr', 'node_modules'));
        expect(message).toContain('npm install');
    });
});

describe('VR launcher — messages that say what to do', () => {
    it('names the missing database and the command that writes it', () => {
        const message = missingDatabaseMessage('/repo/.aura/graph.db', 'repo');
        expect(message).toContain('/repo/.aura/graph.db');
        expect(message).toContain('repo');
        expect(message).toMatch(/Refresh Analysis/);
    });

    it('names the setting that points at AuraVR', () => {
        const message = missingVrRootMessage('/ext/vr');
        expect(message).toContain('/ext/vr');
        expect(message).toContain('auraVisualizer.vrServerPath');
    });
});

describe('VR launcher — opening the headset with adb', () => {
    const URL = 'https://192.168.1.191:8443';

    it('builds the am start that opens Quest Browser', () => {
        expect(adbOpenArgs(URL)).toEqual([
            'shell',
            'am',
            'start',
            '-a',
            'android.intent.action.VIEW',
            '-d',
            URL,
        ]);
    });

    it('shows the same command as the user would type it', () => {
        expect(adbOpenCommand(URL)).toBe(
            'adb shell am start -a android.intent.action.VIEW -d https://192.168.1.191:8443',
        );
    });

    it('translates "no device" into something actionable', () => {
        const message = adbFailureMessage('adb: no devices/emulators found');
        expect(message).toContain('Aucun casque');
        expect(message).toContain('débogage USB');
    });

    it('translates a missing adb', () => {
        expect(adbFailureMessage('spawn adb ENOENT')).toContain('introuvable');
    });

    it('does not blame the cable when the headset answered', () => {
        // "Activity not found" comes *from* the device: it is plugged in.
        expect(adbFailureMessage('Error: Activity not found.')).toBe('Error: Activity not found.');
        expect(adbFailureMessage('error: device unauthorized')).toContain('Aucun casque');
    });

    it('passes any other failure through, trimmed', () => {
        expect(adbFailureMessage('  error: closed  ')).toBe('error: closed');
    });
});
