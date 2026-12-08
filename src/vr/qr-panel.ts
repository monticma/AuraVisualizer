/**
 * qr-panel.ts — the HTML of the "Aura VR" panel that carries the QR code.
 *
 * Pure on purpose: the panel is the one surface a user reads from a headset,
 * so its content is worth a test — the URL escaped, the steps present, and a
 * clear state when the server is not running.
 */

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
            <div class="qr">${svg ?? ''}</div>
            <p class="url"><code>${url}</code></p>
            <ol>
                <li>Open <strong>Quest Browser</strong> and scan the code — or type the address.</li>
                <li>Accept the certificate warning once (<em>Advanced → Continue</em>).</li>
                <li>Press <strong>ENTER VR</strong>.</li>
            </ol>
            ${others.length ? `<p class="alt">Also reachable at ${others.map((a) => `<code>${escapeHtml(a)}</code>`).join(' · ')}</p>` : ''}
            <button id="copy" type="button">Copier l'URL</button>`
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
    .qr { background: #fff; padding: 10px; border-radius: 10px; line-height: 0; }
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
    </script>
</body>
</html>`;
}
