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
    missingDatabaseMessage,
    missingVrRootMessage,
    parseServeOutput,
    pickVrRoot,
    serveArgs,
    serveEnv,
} from './vr-core';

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
    private urls: string[] = [];
    private port = 0;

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
                ...(running ? ['Copier l\'URL', 'Ouvrir'] : []),
                'Arrêter',
            );
            if (pick === 'Copier l\'URL' && running) await vscode.env.clipboard.writeText(running);
            else if (pick === 'Ouvrir' && running) await vscode.env.openExternal(vscode.Uri.parse(running));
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
        this.channel ??= vscode.window.createOutputChannel(CHANNEL_NAME);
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
        this.channel?.dispose();
        this.channel = undefined;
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
        }
        if (!banner.headset.length) return;
        const fresh = banner.headset.filter((url) => !this.urls.includes(url));
        if (!fresh.length) return;
        this.urls.push(...fresh);

        const headset = this.urls[0];
        void vscode.window
            .showInformationMessage(
                `AuraVR écoute sur ${headset} — accepter l'avertissement de certificat dans le casque.`,
                'Copier l\'URL',
                'Ouvrir',
                'Arrêter',
            )
            .then(async (pick) => {
                if (pick === 'Copier l\'URL') await vscode.env.clipboard.writeText(headset);
                else if (pick === 'Ouvrir') await vscode.env.openExternal(vscode.Uri.parse(headset));
                else if (pick === 'Arrêter') this.stop();
            });
    }
}
