/**
 * vr-server.ts — starts AuraVR for the current workspace and stops it again.
 *
 * AuraVR is the headset client of the same graph: it reads `.aura/graph.db`, so
 * "launch" means "run `vr/scripts/serve.mjs` with THIS workspace's database".
 * The process is a child of the extension host (not a terminal): its output is
 * captured, its banner is parsed for the headset URL, and it dies with the
 * extension.
 */
import { spawn, type ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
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
} from './vr-core';
import { qrSvg } from './qr';
import { vrPanelHtml } from './qr-panel';

const CHANNEL_NAME = 'Aura VR';
const PORT_TRIES = 10;

/** True when nothing is listening on `port` — the wrapper refuses a busy one. */
function portFree(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port });
        const done = (free: boolean) => {
            socket.destroy();
            resolve(free);
        };
        socket.setTimeout(400, () => done(false));
        socket.once('connect', () => done(false));
        socket.once('error', () => done(true));
    });
}

export class VrServer {
    private child: ChildProcess | undefined;
    private channel: vscode.OutputChannel | undefined;
    private panel: vscode.WebviewPanel | undefined;
    private urls: string[] = [];
    private port = 0;
    /** Why the last start failed, when it did — the panel shows it. */
    private failure: string | null = null;

    constructor(private readonly extensionUri: vscode.Uri) {}

    get isRunning(): boolean {
        return !!this.child;
    }

    /**
     * Resolves the VR folder, checks the database exists (offering to analyse
     * first), then spawns the wrapper. Every failure says what to do next.
     */
    async start(): Promise<void> {
        if (this.child) {
            const running = this.urls[0];
            const pick = await vscode.window.showInformationMessage(
                `Le serveur VR tourne déjà sur le port ${this.port}.`,
                ...(running ? ['Afficher le QR', 'Copier l\'URL'] : []),
                'Arrêter',
            );
            if (pick === 'Afficher le QR') this.showQr();
            else if (pick === 'Copier l\'URL' && running) await vscode.env.clipboard.writeText(running);
            else if (pick === 'Arrêter') this.stop();
            return;
        }

        const config = vscode.workspace.getConfiguration('auraVisualizer');
        const vrRoot = pickVrRoot(
            config.get<string>('vrServerPath'),
            path.join(this.extensionUri.fsPath, 'vr'),
            (candidate) => existsSync(path.join(candidate, 'scripts', 'serve.mjs')),
        );
        if (!vrRoot) {
            void vscode.window.showErrorMessage(
                missingVrRootMessage(path.join(this.extensionUri.fsPath, 'vr')),
            );
            return;
        }

        this.channel ??= vscode.window.createOutputChannel(CHANNEL_NAME);
        if (!(await this.ensureDependencies(vrRoot.root))) return;

        const workspace = vscode.workspace.workspaceFolders?.[0];
        if (!workspace) {
            void vscode.window.showErrorMessage('Ouvrez un dossier avant de lancer AuraVR.');
            return;
        }

        const dbPath = path.join(workspace.uri.fsPath, '.aura', 'graph.db');
        if (!existsSync(dbPath)) {
            const pick = await vscode.window.showWarningMessage(
                missingDatabaseMessage(dbPath, workspace.name),
                'Analyser maintenant',
            );
            if (pick !== 'Analyser maintenant') return;
            await vscode.commands.executeCommand('auraVisualizer.refresh');
            if (!existsSync(dbPath)) {
                void vscode.window.showErrorMessage(
                    `L'analyse n'a pas produit ${dbPath} — voir la sortie « Aura ».`,
                );
                return;
            }
        }

        const preferred = config.get<number>('vrPort', 8443);
        const port = await this.firstFreePort(preferred);
        if (!port) {
            void vscode.window.showErrorMessage(
                `Aucun port libre entre ${preferred} et ${preferred + PORT_TRIES - 1} — ` +
                'libérez-en un, ou changez « auraVisualizer.vrPort ».',
            );
            return;
        }

        const production = existsSync(path.join(vrRoot.root, 'dist', 'index.html'));
        this.channel.appendLine(`\n$ node ${serveArgs(vrRoot.root, { dbPath, port, production }).join(' ')}`);
        this.channel.appendLine(`  base    ${dbPath}`);
        const origin = vrRoot.source === 'setting' ? 'réglage' : "dépôt de l'extension";
        this.channel.appendLine(`  dossier ${vrRoot.root} (${origin})\n`);

        const child = spawn(
            process.execPath,
            serveArgs(vrRoot.root, { dbPath, port, production }),
            {
                cwd: vrRoot.root,
                env: serveEnv(process.env, { dbPath, port, tls: true }),
                stdio: ['ignore', 'pipe', 'pipe'],
            },
        );
        this.child = child;
        this.port = port;
        this.urls = [];

        const onData = (data: Buffer | string) => this.handleOutput(String(data));
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);

        child.on('error', (error) => {
            this.channel?.appendLine(`spawn error: ${error.message}`);
            void vscode.window.showErrorMessage(`AuraVR n'a pas démarré : ${error.message}`);
            this.child = undefined;
        });

        child.on('exit', (code, signal) => {
            const wasRunning = !!this.child;
            this.child = undefined;
            if (!wasRunning) return;
            this.channel?.appendLine(`\nprocess exited (code ${code ?? '—'}, signal ${signal ?? '—'})`);
            if (code && code !== 0) {
                void vscode.window
                    .showErrorMessage(`AuraVR s'est arrêté (code ${code}).`, 'Voir la sortie')
                    .then((pick) => {
                        if (pick === 'Voir la sortie') this.channel?.show(true);
                    });
            }
        });
    }

    /**
     * The panel the user scans from: one instance, reused. It also works before
     * the server is ready (it then says so), so opening it never lies.
     */
    showQr(): void {
        if (!this.panel) {
            this.panel = vscode.window.createWebviewPanel(
                'auraVrPanel',
                'Aura VR',
                vscode.ViewColumn.Beside,
                { enableScripts: true, retainContextWhenHidden: true },
            );
            this.panel.onDidDispose(() => {
                this.panel = undefined;
            });
            this.panel.webview.onDidReceiveMessage((message: unknown) => {
                const type = (message as { type?: string } | undefined)?.type;
                if (type === 'copy' && this.urls[0]) void vscode.env.clipboard.writeText(this.urls[0]);
                if (type === 'adb' && this.urls[0]) this.openOnHeadset(this.urls[0]);
            });
        }
        this.renderPanel();
        this.panel.reveal(vscode.ViewColumn.Beside, true);
    }

    /**
     * Opens the address in Quest Browser from here. The headset is an Android
     * device with dev mode on: one `adb am start` and the page is up, no
     * virtual keyboard, no scanner Quest Browser does not have.
     */
    private openOnHeadset(url: string): void {
        this.channel?.appendLine(`adb: ${adbOpenCommand(url)}`);
        const child = spawn('adb', adbOpenArgs(url), { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr?.on('data', (chunk) => (stderr += String(chunk)));
        child.on('error', (error) => void vscode.window.showErrorMessage(adbFailureMessage(String(error))));
        child.on('close', (code) => {
            if (code === 0) {
                void vscode.window.showInformationMessage(
                    "Adresse envoyée au casque : elle s'ouvre dans Quest Browser.",
                );
            } else {
                void vscode.window.showErrorMessage(adbFailureMessage(stderr));
            }
        });
    }

    private renderPanel(): void {
        if (!this.panel) return;
        const url = this.urls[0] ?? null;
        const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
        this.panel.webview.html = vrPanelHtml(
            { url, port: this.port, addresses: this.urls, failure: this.failure },
            url ? qrSvg(url) : null,
            nonce,
        );
    }

    /** SIGTERM first — the wrapper forwards it to tsx, which closes the server. */
    stop(): void {
        const child = this.child;
        if (!child) return;
        this.channel?.appendLine('stop requested');
        child.kill('SIGTERM');
        const killTimer = setTimeout(() => {
            if (this.child === child) {
                this.channel?.appendLine('SIGTERM ignored — SIGKILL');
                child.kill('SIGKILL');
            }
        }, 3000);
        child.once('exit', () => clearTimeout(killTimer));
    }

    dispose(): void {
        this.stop();
        this.panel?.dispose();
        this.panel = undefined;
        this.channel?.dispose();
        this.channel = undefined;
    }

    /**
     * `npm install` once, in a cancellable notification, then the start goes on
     * by itself: a missing `node_modules` is a first-run state, not an error to
     * hand back to the user.
     */
    private async ensureDependencies(root: string): Promise<boolean> {
        if (hasVrDependencies(root, existsSync)) return true;

        const pick = await vscode.window.showErrorMessage(
            missingDependenciesMessage(root),
            'Installer maintenant',
        );
        if (pick !== 'Installer maintenant') return false;

        this.channel?.show(true);
        const installed = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'AuraVR — npm install…',
                cancellable: true,
            },
            (_progress, token) =>
                new Promise<boolean>((resolve) => {
                    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
                    const child = spawn(npm, ['install', '--no-audit', '--no-fund'], {
                        cwd: root,
                        stdio: ['ignore', 'pipe', 'pipe'],
                    });
                    token.onCancellationRequested(() => child.kill('SIGTERM'));
                    child.stdout?.on('data', (data: Buffer) => this.channel?.append(String(data)));
                    child.stderr?.on('data', (data: Buffer) => this.channel?.append(String(data)));
                    child.on('error', (error) => {
                        this.channel?.appendLine(`npm: ${error.message}`);
                        resolve(false);
                    });
                    child.on('exit', (code) => resolve(code === 0 && hasVrDependencies(root, existsSync)));
                }),
        );

        if (!installed) {
            void vscode.window
                .showErrorMessage("L'installation a échoué — voir la sortie « Aura VR ».", 'Voir la sortie')
                .then((answer) => {
                    if (answer === 'Voir la sortie') this.channel?.show(true);
                });
            return false;
        }
        this.channel?.appendLine('npm install: terminé');
        return true;
    }

    private async firstFreePort(start: number): Promise<number | null> {
        for (let port = start; port < start + PORT_TRIES; port++) {
            if (await portFree(port)) return port;
        }
        return null;
    }

    /** Feeds the output channel, and reacts to the banner exactly once. */
    private handleOutput(text: string): void {
        this.channel?.append(text);
        const banner = parseServeOutput(text);
        if (banner.failure && !this.child?.killed) {
            this.channel?.appendLine(`! ${banner.failure}`);
            this.failure = banner.failure;
            this.renderPanel();
        }
        if (!banner.headset.length) return;
        const fresh = banner.headset.filter((url) => !this.urls.includes(url));
        if (!fresh.length) return;
        this.urls.push(...fresh);
        this.failure = null;

        const headset = this.urls[0];
        // The code on screen IS the way in: open it once, not on every banner.
        const firstReady = !this.panel;
        this.renderPanel();
        if (firstReady) this.showQr();
        void vscode.window
            .showInformationMessage(
                `AuraVR écoute sur ${headset} — scanner le QR code (À propos : accepter le certificat une fois).`,
                'Afficher le QR',
                'Copier l\'URL',
                'Arrêter',
            )
            .then(async (pick) => {
                if (pick === 'Afficher le QR') this.showQr();
                else if (pick === 'Copier l\'URL') await vscode.env.clipboard.writeText(headset);
                else if (pick === 'Arrêter') this.stop();
            });
    }
}
