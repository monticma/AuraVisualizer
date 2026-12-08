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

    it('shows the address, the code and the three steps once ready', () => {
        const page = html({}, qrSvg(URL));
        expect(page).toContain('<svg');
        expect(page).toContain(URL);
        expect(page).toMatch(/Quest Browser/);
        expect(page).toMatch(/certificate warning/);
        expect(page).toMatch(/ENTER VR/);
    });

    it('says the server is not ready instead of showing an empty box', () => {
        const page = html({ url: null, addresses: [] });
        expect(page).toContain("n'est pas encore prêt");
        expect(page).toContain('Aura: Start VR Server');
        expect(page).not.toContain('class="qr"');
        expect(page).not.toContain('<svg');
    });

    it('lists the other LAN addresses but not the one in the code', () => {
        const page = html({ addresses: [URL, 'https://10.0.0.5:8443'] }, qrSvg(URL));
        expect(page).toContain('https://10.0.0.5:8443');
        expect(page.match(new RegExp(URL, 'g'))?.length).toBe(1);
    });

    it('shows a start failure in plain text', () => {
        const page = html({ url: null, addresses: [], failure: '✗ le port 8443 est déjà occupé' });
        expect(page).toContain('occupé');
    });

    it('escapes what it prints', () => {
        const page = html({ url: 'https://x/?a=1&b=2', addresses: [], failure: '<script>alert(1)</script>' });
        expect(page).toContain('a=1&amp;b=2');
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
