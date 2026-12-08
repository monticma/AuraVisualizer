/**
 * qr-panel.ts — the HTML of the "Aura VR" panel.
 *
 * Quest Browser has no QR reader, so the code is not the way in: the panel
 * leads with the address and an `adb` button that opens it from the desktop,
 * and shows the QR below, useful only from a phone or a scanner app.
 *
 * Pure on purpose: this is the one surface a user reads while wearing a
 * headset, so its content is worth a test — the URL escaped, the steps
 * present, the command exact, and a clear state when the server is down.
 */

import { adbOpenCommand } from './vr-core';

export interface VrPanelModel {
    /** The address to type or scan; null while the server is not ready. */
    url: string | null;
    port: number;
    /** Every LAN address reported by the server, when there are several. */
    addresses: string[];
    /** Set when the start failed, so the panel says why instead of showing nothing. */
    failure?: string | null;
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** The whole document, ready for `webview.html`. */
export function vrPanelHtml(model: VrPanelModel, svg: string | null, nonce: string): string {
    const url = model.url ? escapeHtml(model.url) : '';
    const others = model.addresses.filter((address) => address !== model.url);

    const body = model.url
        ? `
            <p class="url"><code>${url}</code></p>
            <div class="actions">
                <button id="open" type="button">Ouvrir dans le casque (adb)</button>
                <button id="copy" type="button" class="ghost">Copier l'URL</button>
            </div>
            <pre class="cmd"><code>${escapeHtml(adbOpenCommand(model.url))}</code></pre>
            <ol>
                <li>Branchez le casque en USB (débogage autorisé) et cliquez ci-dessus.</li>
                <li>Acceptez l'avertissement de certificat une fois (<em>Avancé → Continuer</em>).</li>
                <li>Appuyez sur <strong>ENTER VR</strong>.</li>
            </ol>
            ${others.length ? `<p class="alt">Aussi joignable à ${others.map((a) => `<code>${escapeHtml(a)}</code>`).join(' · ')}</p>` : ''}
            <p class="alt">
                Quest Browser n'a pas de lecteur de QR : le code ci-dessous ne sert que depuis un
                téléphone, ou une app de scan installée dans le casque. Sans câble, tapez l'adresse
                une fois — l'historique du navigateur s'en souvient.
            </p>
            <div class="qr">${svg ?? ''}</div>`
        : `
            <p class="empty">Le serveur VR n'est pas encore prêt.</p>
            <p class="alt">Lancez <strong>Aura: Start VR Server</strong> : l'adresse et le QR code apparaîtront ici.</p>`;

    const failure = model.failure
        ? `<p class="failure">${escapeHtml(model.failure)}</p>`
        : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Aura VR</title>
<style>
    :root { color-scheme: dark; }
    body {
        margin: 0; padding: 24px;
        font-family: var(--vscode-font-family, -apple-system, "Segoe UI", sans-serif);
        background: var(--vscode-editor-background, #0d1117);
        color: var(--vscode-foreground, #c9d1d9);
        display: flex; flex-direction: column; align-items: center; gap: 14px;
    }
    h1 { font-size: 16px; font-weight: 600; margin: 0; letter-spacing: .02em; }
    .qr { background: #fff; padding: 10px; border-radius: 10px; line-height: 0; opacity: .9; }
    .actions { display: flex; gap: 8px; align-items: center; }
    .cmd {
        margin: 0; padding: 6px 9px; font-size: 11px; line-height: 1.5; max-width: 100%;
        overflow-x: auto; user-select: all; border-radius: 5px;
        font-family: var(--vscode-editor-font-family, monospace);
        background: rgba(127, 127, 127, .14);
    }
    .cmd code { white-space: pre; }
    .url { margin: 0; font-size: 14px; user-select: all; }
    .url code, .alt code { font-family: var(--vscode-editor-font-family, monospace); }
    ol { margin: 4px 0 0; padding-left: 20px; font-size: 12px; line-height: 1.7; max-width: 420px; }
    .alt { font-size: 11px; opacity: .65; margin: 0; text-align: center; }
    .empty { font-size: 13px; margin: 0; }
    .failure { font-size: 12px; color: #f85149; margin: 0; max-width: 460px; white-space: pre-wrap; }
    button {
        margin-top: 4px; padding: 5px 12px; font-size: 12px; cursor: pointer;
        color: var(--vscode-button-foreground, #fff);
        background: var(--vscode-button-background, #1f6feb);
        border: 1px solid transparent; border-radius: 5px;
    }
    button:hover { background: var(--vscode-button-hoverBackground, #388bfd); }
    button.ghost {
        color: var(--vscode-foreground, #c9d1d9);
        background: transparent; border-color: rgba(127, 127, 127, .5);
    }
    button.ghost:hover { background: rgba(127, 127, 127, .18); }
</style>
</head>
<body>
    <h1>🥽 Aura VR</h1>
    ${body}
    ${failure}
    <script nonce="${nonce}">
        const api = acquireVsCodeApi();
        const copy = document.getElementById('copy');
        if (copy) copy.addEventListener('click', () => api.postMessage({ type: 'copy' }));
        const open = document.getElementById('open');
        if (open) open.addEventListener('click', () => api.postMessage({ type: 'adb' }));
    </script>
</body>
</html>`;
}
