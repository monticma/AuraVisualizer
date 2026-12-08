import { describe, it, expect } from 'vitest';
import { qrSvg } from '../vr/qr';
import { vrPanelHtml } from '../vr/qr-panel';

const URL = 'https://192.168.1.191:8443';

describe('VR panel — the QR code', () => {
    it('encodes the address as an SVG', () => {
        const svg = qrSvg(URL);
        expect(svg.startsWith('<svg')).toBe(true);
        expect(svg).toContain('viewBox');
    });

    it('is stable: the same address gives the same code', () => {
        expect(qrSvg(URL)).toBe(qrSvg(URL));
    });

    it('changes when the address changes', () => {
        expect(qrSvg('https://192.168.1.191:8443')).not.toBe(qrSvg('https://192.168.1.191:8444'));
    });
});

describe('VR panel — what the user sees', () => {
    const html = (model: Partial<Parameters<typeof vrPanelHtml>[0]>, svg: string | null = null) =>
        vrPanelHtml({ url: URL, port: 8443, addresses: [URL], ...model }, svg, 'nonce-1');

    it('leads with the address and the steps once ready', () => {
        const page = html({}, qrSvg(URL));
        expect(page).toContain('<svg');
        expect(page).toContain(URL);
        expect(page).toMatch(/Quest Browser/);
        expect(page).toMatch(/certificat/);
        expect(page).toMatch(/ENTER VR/);
    });

    it('offers the adb command that actually opens the headset', () => {
        const page = html({}, qrSvg(URL));
        expect(page).toContain('Ouvrir dans le casque (adb)');
        expect(page).toContain(
            `adb shell am start -a android.intent.action.VIEW -d ${URL}`,
        );
        expect(page).toContain('id="open"');
    });

    it('says the truth about scanning: no reader in Quest Browser', () => {
        const page = html({}, qrSvg(URL));
        expect(page).toMatch(/n&#39;a pas de lecteur de QR|n'a pas de lecteur de QR/);
    });

    it('says the server is not ready instead of showing an empty box', () => {
        const page = html({ url: null, addresses: [] });
        expect(page).toContain("n'est pas encore prêt");
        expect(page).toContain('Aura: Start VR Server');
        expect(page).not.toContain('class="qr"');
        expect(page).not.toContain('<svg');
    });

    it('lists the other LAN addresses, but not the one already shown', () => {
        const page = html({ addresses: [URL, 'https://10.0.0.5:8443'] }, qrSvg(URL));
        const alt = page.slice(page.indexOf('Aussi joignable'));
        expect(alt).toContain('https://10.0.0.5:8443');
        expect(alt.slice(0, alt.indexOf('</p>'))).not.toContain(URL);
    });

    it('shows a start failure in plain text', () => {
        const page = html({ url: null, addresses: [], failure: '✗ le port 8443 est déjà occupé' });
        expect(page).toContain('occupé');
    });

    it('escapes what it prints', () => {
        const page = html({ url: 'https://x/?a=1&b=2', addresses: [], failure: '<script>alert(1)</script>' });
        expect(page).toContain('a=1&amp;b=2');
        expect(page).not.toContain('-d https://x/?a=1&b=2<');
        expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(page).not.toContain('<script>alert(1)</script>');
    });

    it('locks the page down: CSP, and the script carries the nonce', () => {
        const page = html({}, qrSvg(URL));
        expect(page).toContain("default-src 'none'");
        expect(page).toContain('script-src \'nonce-nonce-1\'');
        expect(page).toContain('<script nonce="nonce-1">');
    });
});
