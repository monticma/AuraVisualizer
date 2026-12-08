/**
 * WebviewProvider.ts — Manages the 3D visualization webview panel.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { Worker } from 'worker_threads';
import type { GraphData, GraphMeta, GraphLink } from '../analyzer/index';
import type { GraphDB } from '../graph-db';
import { DEFAULT_FIX_KEYWORDS, normalizeRiskWindow } from '../risk/risk-core';
import { parseDeadCodeRules } from '../analysis/dead-code';
import { ARCH_RULES_FILE, parseArchRules } from '../arch/arch-core';
import type { RiskSnapshot } from '../risk/risk-service';
import { parseAnnotations, serializeAnnotations, withNote, withoutNote, type AnnotationMap } from '../annotations';
import { saveOrCopyText, saveBinary } from '../export/save';
import { makeWarp, mergeWarpUpdate, parseWarps, removeWarp, serializeWarps, upsertWarp, type WarpList } from '../warps';
import type { FunctionFlow } from '../flow/flow-core';
import type { ViewLinkPayload } from '../deeplinks';
import type { BranchReviewPayload } from '../git/branch-diff-core';
import type { TransitiveDirection, TransitiveResult } from '../analysis/transitive';
import { applyImportedMetrics } from '../metrics/metrics-core';
import { readMetrics } from '../metrics/metrics-store';

/** Whitelist of webview-editable settings, with per-key validation. */
const SETTING_NORMALIZERS: Record<string, (v: unknown) => unknown> = {
    linkStyle: (v) => (v === 'curved' ? 'curved' : 'straight'),
    linkCurvature: (v) => clampNumber(v, 0, 1, 0.25),
    selectedNodeEffect: (v) => (v === 'bloom' ? 'bloom' : 'glow'),
    bloomStrength: (v) => clampNumber(v, 0, 5, 1.2),
    bloomRadius: (v) => clampNumber(v, 0, 2, 0.6),
    bloomThreshold: (v) => clampNumber(v, 0, 1, 0),
    riskWindow: (v) => normalizeRiskWindow(v),
    riskCentrality: (v) => v === true,
    complexityTrendThreshold: (v) => clampNumber(v, 0, 20, 0.5),
    rotateSpeed: (v) => clampNumber(v, 1, 5, 1),
    flightSpeed: (v) => clampNumber(v, 0.25, 4, 1),
    flightSmoothing: (v) => clampNumber(v, 0.02, 0.5, 0.12),
    mouseSensitivity: (v) => clampNumber(v, 0.0005, 0.01, 0.0022),
    invertY: (v) => v === true,
    gamepadEnabled: (v) => v !== false,
    codeLens: (v) => v !== false,
    hover: (v) => v !== false,
    autoRefresh: (v) => v === true,
    followEditor: (v) => v === true,
    edgeClickSelect: (v) => v !== false,
    breadcrumbs: (v) => v === true,
    focusDistance: (v) => clampNumber(v, 40, 400, 120),
    mermaidNodeLimit: (v) => Math.round(clampNumber(v, 0, 5000, 300)),
    mermaidEdgeLimit: (v) => Math.round(clampNumber(v, 0, 20000, 500)),
    graphClusters: (v) => (v === 'full' ? 'full' : 'first-level'),
    graphmlGroups: (v) => (v === 'nested' ? 'nested' : 'attribute'),
};

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
    return typeof value === 'number' && isFinite(value)
        ? Math.min(max, Math.max(min, value))
        : fallback;
}

/** Sanity-check the rotation-speed setting (1 = default, 5 = fastest). */
function normalizeRotateSpeed(value: unknown): number {
    return typeof value === 'number' && isFinite(value)
        ? Math.min(5, Math.max(1, value))
        : 1;
}

export class WebviewProvider {
    public static readonly viewType = 'auraVisualizer.graphView';
    private panel: vscode.WebviewPanel | undefined;
    private readonly extensionUri: vscode.Uri;
    private readonly workspaceState: vscode.Memento;
    private disposables: vscode.Disposable[] = [];
    private onOpenFileEmitter = new vscode.EventEmitter<{ path: string; line?: number }>();
    public readonly onOpenFile = this.onOpenFileEmitter.event;
    private onDisposeEmitter = new vscode.EventEmitter<void>();
    public readonly onDidDispose = this.onDisposeEmitter.event;
    private pendingData: GraphData | undefined;
    private pendingHistoryIndex: unknown | undefined;
    private pendingDeltas: unknown[] = [];
    private pendingFocus: string | undefined;
    private pendingNodeFocus: { nodeId: string; reveal: boolean } | undefined;
    private pendingFollowEditor: string | undefined;
    private pendingShowRiskTab = false;
    private pendingShowArchTab = false;
    private pendingArchFocus: string | undefined;
    private pendingQuery: { expr: string; mode: 'highlight' | 'filter' | 'select' } | undefined;
    private pendingBlastRadius: string[] | undefined;
    private pendingFlow: { nodeId: string; line: number; language: string; name?: string } | undefined;
    private pendingCaptureWarp = false;
    /** Decoded view link (V3-06) waiting for the next `graphRendered`. */
    private pendingViewLink: ViewLinkPayload | undefined;
    /** Branch review summary (V3-07) waiting for the next `graphRendered`. */
    private pendingReview: BranchReviewPayload | undefined;
    /** Symbol search jump (V3-09) waiting for the next `graphRendered`. */
    private pendingSymbolFocus: { fileId: string; symbolName: string } | undefined;
    /** `◫ View in` from the sidebar card, waiting for the graph to render. */
    private pendingShowInTab: { tab: 'graph' | 'city' | 'treemap'; nodeId: string } | undefined;
    /** Pending answer to `requestViewLink` (palette "copy link" round-trip). */
    private viewLinkResolver: ((state: Record<string, unknown> | undefined) => void) | undefined;
    private webviewReady = false;
    /**
     * True once the webview reported that a graph was actually rendered.
     * Focus / blast / flowchart messages need the ForceGraph3D instance, so they
     * are queued until then (cold start: the panel opens before the analysis
     * finishes, and the action used to be dropped).
     */
    private graphReady = false;
    /** One warning per session when the webview reports a broken render. */
    private renderFailureShown = false;

    private static readonly VIEW_STATE_KEY = 'aura.viewState';

    private getGraphDB: () => GraphDB | undefined;
    private getHostData: {
        riskSnapshot?: () => RiskSnapshot | undefined;
        workingTree?: () => Record<string, string>;
        transitive?: (nodeId: string, direction: TransitiveDirection) => TransitiveResult | undefined;
    };

    constructor(
        extensionUri: vscode.Uri,
        workspaceState: vscode.Memento,
        getGraphDB: () => GraphDB | undefined = () => undefined,
        getHostData: { riskSnapshot?: () => RiskSnapshot | undefined; workingTree?: () => Record<string, string>; transitive?: (nodeId: string, direction: TransitiveDirection) => TransitiveResult | undefined } = {},
    ) {
        this.extensionUri = extensionUri;
        this.workspaceState = workspaceState;
        this.getGraphDB = getGraphDB;
        this.getHostData = getHostData;
    }

    public show(): vscode.WebviewPanel {
        if (this.panel) {
            this.panel.reveal(vscode.ViewColumn.One);
            return this.panel;
        }

        this.panel = vscode.window.createWebviewPanel(
            WebviewProvider.viewType,
            'Aura — 3D Visualizer',
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(this.extensionUri, 'out', 'webview')
                ]
            }
        );

        this.initPanel();
        return this.panel;
    }

    public restore(panel: vscode.WebviewPanel): void {
        this.panel = panel;
        panel.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this.extensionUri, 'out', 'webview')
            ]
        };
        this.initPanel();
    }

    private initPanel(): void {
        if (!this.panel) return;
        this.webviewReady = false;
        this.graphReady = false;

        this.panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'resources', 'aura-star-icon.png');
        this.panel.webview.html = this.getHtmlContent(this.panel.webview);

        this.setupMessageHandler();

        this.panel.onDidDispose(() => {
            this.panel = undefined;
            this.webviewReady = false;
            this.graphReady = false;
            this.pendingDeltas = [];
            this.pendingNodeFocus = undefined;
            this.pendingFollowEditor = undefined;
            this.pendingShowRiskTab = false;
            this.pendingShowArchTab = false;
            this.pendingArchFocus = undefined;
            this.pendingQuery = undefined;
            this.pendingBlastRadius = undefined;
            this.pendingCaptureWarp = false;
            this.pendingViewLink = undefined;
            this.pendingReview = undefined;
            this.pendingSymbolFocus = undefined;
            this.viewLinkResolver = undefined;
            this.disposables.forEach(d => d.dispose());
            this.disposables = [];
            this.onDisposeEmitter.fire();
        });
    }

    private setupMessageHandler(): void {
        if (!this.panel) return;
        this.panel.webview.onDidReceiveMessage(
            (message: { type: string; payload?: Record<string, unknown> }) => {
                switch (message.type) {
                    case 'ready':
                        this.webviewReady = true;
                        // Refresh settings from the workspace: the HTML embedded a
                        // snapshot at panel creation, which can be stale.
                        this.sendSettings();
                        if (this.pendingData) {
                            this.panel?.webview.postMessage({ type: 'graphData', payload: this.pendingData });
                        }
                        if (this.pendingHistoryIndex) {
                            this.panel?.webview.postMessage({ type: 'historyIndex', payload: this.pendingHistoryIndex });
                        }
                        for (const delta of this.pendingDeltas) {
                            this.panel?.webview.postMessage({ type: 'historyDelta', payload: delta });
                        }
                        if (this.pendingFocus) {
                            this.panel?.webview.postMessage({ type: 'riskFocusFile', payload: { nodeId: this.pendingFocus } });
                            this.pendingFocus = undefined;
                        }
                        if (this.pendingShowRiskTab) {
                            this.panel?.webview.postMessage({ type: 'showRiskTab' });
                            this.pendingShowRiskTab = false;
                        }
                        if (this.pendingShowArchTab) {
                            this.panel?.webview.postMessage({ type: 'showArchTab' });
                            this.pendingShowArchTab = false;
                        }
                        if (this.pendingArchFocus) {
                            this.panel?.webview.postMessage({ type: 'archFocusFile', payload: { nodeId: this.pendingArchFocus } });
                            this.pendingArchFocus = undefined;
                        }
                        if (this.pendingQuery) {
                            this.panel?.webview.postMessage({ type: 'applyQuery', payload: this.pendingQuery });
                            this.pendingQuery = undefined;
                        }
                        const workingTree = this.getHostData.workingTree?.();
                        if (workingTree) {
                            this.panel?.webview.postMessage({ type: 'workingTree', payload: { files: workingTree } });
                        }
                        void this.sendAnnotations();
                        void this.sendWarps();
                        // The flowchart only needs the scripts, not a graph.
                        this.flushPendingFlow();
                        break;
                    case 'graphRendered':
                        // The webview has a live ForceGraph3D instance: this is the
                        // first moment focus / blast radius / flowchart can work.
                        console.log('[aura] graph rendered', JSON.stringify(message.payload || {}));
                        this.graphReady = true;
                        this.flushGraphActions();
                        break;
                    case 'renderFailed': {
                        // The webview could not build a usable ForceGraph3D (no
                        // instance, empty dataset or a zero-size panel) — keep the
                        // queued actions and tell the user instead of pretending
                        // the graph is live.
                        const report = JSON.stringify(message.payload || {});
                        console.error('[aura] graph render failed', report);
                        this.graphReady = false;
                        if (!this.renderFailureShown) {
                            this.renderFailureShown = true;
                            void vscode.window.showWarningMessage(
                                'Aura: the 3D graph could not be built (see the Extension Host log for details). Try Aura: Refresh Visualization.',
                            );
                        }
                        break;
                    }
                    case 'openFile':
                        if (message.payload) {
                            this.onOpenFileEmitter.fire({
                                path: message.payload.path as string,
                                line: message.payload.line as number | undefined
                            });
                        }
                        break;
                    case 'askAura':
                        if (message.payload) {
                            void vscode.commands.executeCommand('auraVisualizer.askAura', message.payload);
                        }
                        break;
                    case 'requestRefresh':
                        vscode.commands.executeCommand('auraVisualizer.refresh');
                        break;
                    case 'requestExport':
                        vscode.commands.executeCommand('auraVisualizer.exportGraph');
                        break;
                    case 'requestExportImage':
                        void vscode.commands.executeCommand('auraVisualizer.exportImage');
                        break;
                    case 'exportImageData':
                        if (message.payload && typeof message.payload.dataUrl === 'string') {
                            void this.handleExportImageData(message.payload.dataUrl);
                        }
                        break;
                    case 'exportText': {
                        // A view exporting what it knows (CSV, Markdown, SVG):
                        // the host offers Save… or Copy to clipboard.
                        const p = (message.payload || {}) as {
                            kind?: string;
                            filename?: string;
                            content?: string;
                        };
                        if (p && typeof p.content === 'string' && p.content) {
                            const name = typeof p.filename === 'string' && p.filename
                                ? p.filename
                                : 'aura-export.txt';
                            const ext = (name.split('.').pop() || '').toLowerCase();
                            const filters: Record<string, string[]> = ext === 'csv'
                                ? { CSV: ['csv'] }
                                : ext === 'md'
                                    ? { Markdown: ['md'] }
                                    : ext === 'svg'
                                        ? { SVG: ['svg'] }
                                        : { Text: ['txt'] };
                            void saveOrCopyText(p.kind || 'Export', p.content, name, filters);
                        }
                        break;
                    }
                    case 'exportImageError':
                        if (message.payload && typeof message.payload.message === 'string') {
                            void vscode.window.showWarningMessage('Aura: PNG export failed — ' + message.payload.message);
                        }
                        break;
                    case 'saveViewState':
                        if (message.payload) {
                            this.workspaceState.update(WebviewProvider.VIEW_STATE_KEY, message.payload);
                        }
                        break;
                    case 'viewLinkState':
                        // Answer to requestViewLink(): hand the live state to the
                        // command that is waiting for it.
                        if (this.viewLinkResolver) {
                            const resolve = this.viewLinkResolver;
                            this.viewLinkResolver = undefined;
                            resolve(message.payload);
                        }
                        break;
                    case 'copyViewLink':
                        // Toolbar button: the state is already in the payload.
                        void vscode.commands.executeCommand('auraVisualizer.copyViewLink', message.payload);
                        break;
                    case 'renameCommunity': {
                        const p = (message.payload || {}) as { key?: string; label?: string };
                        const db = this.getGraphDB();
                        if (db && p.key) {
                            db.setCommunityLabel(p.key, typeof p.label === 'string' ? p.label : '');
                            const communities = db.getCommunitySnapshot();
                            if (this.pendingData) this.pendingData.meta.communities = communities;
                            this.panel?.webview.postMessage({ type: 'communities', payload: { communities } });
                        }
                        break;
                    }
                    case 'requestViewState':
                        this.sendSavedViewState();
                        break;
                    case 'requestTransitive': {
                        // Detail panel, transitive imports/dependents (V3-08).
                        const p = (message.payload || {}) as { nodeId?: string; direction?: string };
                        if (!p.nodeId) break;
                        const direction: TransitiveDirection = p.direction === 'in' ? 'in' : 'out';
                        const result = this.getHostData.transitive?.(p.nodeId, direction);
                        this.panel?.webview.postMessage({
                            type: 'transitiveResult',
                            payload: { nodeId: p.nodeId, direction, result },
                        });
                        break;
                    }
                    case 'requestArchRules':
                        void this.sendArchRules();
                        break;
                    case 'openDeadCodeRulesFile':
                        void vscode.commands.executeCommand('auraVisualizer.deadCodeRules');
                        break;
                    case 'saveArchRules': {
                        const p = (message.payload || {}) as { text?: string };
                        void this.handleSaveArchRules(typeof p.text === 'string' ? p.text : '');
                        break;
                    }
                    case 'openArchRulesFile':
                        void vscode.commands.executeCommand('auraVisualizer.archRules');
                        break;
                    case 'createArchBaseline':
                        void vscode.commands.executeCommand('auraVisualizer.baselineArch');
                        break;
                    case 'resetArchBaseline':
                        void vscode.commands.executeCommand('auraVisualizer.resetArchBaseline');
                        break;
                    case 'exportArchViolations': {
                        const p = (message.payload || {}) as { markdown?: string };
                        if (p.markdown) void this.handleExportArchViolations(p.markdown);
                        break;
                    }
                    case 'exportResolution':
                        void this.handleExportResolution();
                        break;
                    case 'exportGraphFormat':
                        void this.handleExportGraphFormat(message.payload);
                        break;
                    case 'requestDeadCodeRules':
                        void this.sendDeadCodeRules();
                        break;
                    case 'saveDeadCodeRules': {
                        const p = (message.payload || {}) as { text?: string };
                        void this.handleSaveDeadCodeRules(typeof p.text === 'string' ? p.text : '');
                        break;
                    }
                    case 'requestSavedQueries': {
                        const db = this.getGraphDB();
                        let queries: Array<{ id: string; name: string; expr: string; mode: string; createdAt: number }> = [];
                        if (db) {
                            try { queries = db.listSavedQueries().map(q => ({ id: q.id, name: q.name, expr: q.expr, mode: q.mode, createdAt: q.createdAt })); }
                            catch (err) { console.error('[aura] listSavedQueries failed:', err); }
                        }
                        this.panel?.webview.postMessage({ type: 'savedQueries', payload: { queries } });
                        break;
                    }
                    case 'addSavedQuery': {
                        const db = this.getGraphDB();
                        const p = (message.payload || {}) as { id?: string; name?: string; expr?: string; mode?: string };
                        if (db && p.expr) {
                            const name = p.name || (p.expr.length > 50 ? p.expr.slice(0, 47) + '...' : p.expr);
                            const id = p.id || 'q_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
                            db.addSavedQuery({ id, name, expr: p.expr, mode: p.mode || 'highlight' });
                            const queries = db.listSavedQueries().map(q => ({ id: q.id, name: q.name, expr: q.expr, mode: q.mode, createdAt: q.createdAt }));
                            this.panel?.webview.postMessage({ type: 'savedQueries', payload: { queries } });
                        }
                        break;
                    }
                    case 'updateSavedQuery': {
                        const db = this.getGraphDB();
                        const p = (message.payload || {}) as { id?: string; name?: string; expr?: string; mode?: string };
                        if (db && p.id && p.expr) {
                            const name = (p.name || '').trim() || (p.expr.length > 50 ? p.expr.slice(0, 47) + '...' : p.expr);
                            db.updateSavedQuery({ id: p.id, name, expr: p.expr, mode: p.mode || 'highlight' });
                            const queries = db.listSavedQueries().map(q => ({ id: q.id, name: q.name, expr: q.expr, mode: q.mode, createdAt: q.createdAt }));
                            this.panel?.webview.postMessage({ type: 'savedQueries', payload: { queries } });
                        }
                        break;
                    }
                    case 'deleteSavedQuery': {
                        const db = this.getGraphDB();
                        const p = (message.payload || {}) as { id?: string };
                        if (db && p.id) {
                            db.deleteSavedQuery(p.id);
                            const queries = db.listSavedQueries().map(q => ({ id: q.id, name: q.name, expr: q.expr, mode: q.mode, createdAt: q.createdAt }));
                            this.panel?.webview.postMessage({ type: 'savedQueries', payload: { queries } });
                        }
                        break;
                    }
                    case 'exportRiskReport': {
                        const p = (message.payload || {}) as { markdown?: string };
                        if (p.markdown) {
                            void this.handleExportRiskReport(p.markdown);
                        }
                        break;
                    }
                    case 'updateSetting': {
                        const p = (message.payload || {}) as { key?: string; value?: unknown };
                        const normalize = p.key ? SETTING_NORMALIZERS[p.key] : undefined;
                        if (p.key && normalize) {
                            const config = vscode.workspace.getConfiguration('auraVisualizer');
                            void config.update(p.key, normalize(p.value), vscode.ConfigurationTarget.Workspace).then(
                                undefined,
                                () => { /* no workspace folder open — nothing to persist */ }
                            );
                        }
                        break;
                    }
                    case 'copyToClipboard': {
                        // Shallow-clone warning (V3-14) copies `git fetch --unshallow`.
                        const p = (message.payload || {}) as { text?: string };
                        if (p.text) void vscode.env.clipboard.writeText(String(p.text));
                        break;
                    }
                    case 'openSettings':
                        void vscode.commands.executeCommand('workbench.action.openSettings', '@ext:monticma-aura.aura-visualizer-3D');
                        break;
                    case 'saveNote': {
                        const p = (message.payload || {}) as { path?: string; text?: string; color?: string };
                        if (p.path) {
                            void this.handleSaveNote(p.path, p.text || '', p.color);
                        }
                        break;
                    }
                    case 'deleteNote': {
                        const p = (message.payload || {}) as { path?: string };
                        if (p.path) {
                            void this.handleDeleteNote(p.path);
                        }
                        break;
                    }
                    case 'saveWarp': {
                        const p = (message.payload || {}) as { warp?: unknown };
                        if (p.warp) {
                            void this.handleSaveWarp(p.warp);
                        }
                        break;
                    }
                    case 'deleteWarp': {
                        const p = (message.payload || {}) as { id?: string };
                        if (p.id) {
                            void this.handleDeleteWarp(p.id);
                        }
                        break;
                    }
                    case 'requestFlow': {
                        const p = (message.payload || {}) as { fileId?: string; line?: number; language?: string };
                        if (p.fileId && typeof p.line === 'number' && p.language) {
                            void this.handleFlowRequest(p.fileId, p.line, p.language);
                        }
                        break;
                    }
                }
            },
            null,
            this.disposables
        );
    }

    private async handleExportRiskReport(markdown: string): Promise<void> {
        try {
            await saveOrCopyText('Risk report', markdown, 'risk-report.md', { Markdown: ['md'] });
        } catch (err) {
            vscode.window.showErrorMessage(
                'Aura: Failed to export risk report: ' + (err instanceof Error ? err.message : String(err))
            );
        }
    }

    private async handleExportArchViolations(markdown: string): Promise<void> {
        try {
            await saveOrCopyText('Architecture violations', markdown, 'arch-violations.md', { Markdown: ['md'] });
        } catch (err) {
            vscode.window.showErrorMessage(
                'Aura: Failed to export the architecture report: ' + (err instanceof Error ? err.message : String(err))
            );
        }
    }

    /**
     * The report is built by the host (`resolutionMarkdown`) so the export, the
     * modal and the MCP tool cannot drift apart — the command owns it.
     */
    private async handleExportResolution(): Promise<void> {
        try {
            await vscode.commands.executeCommand('auraVisualizer.exportResolutionReport');
        } catch (err) {
            vscode.window.showErrorMessage(
                'Aura: Failed to export the resolution report: ' + (err instanceof Error ? err.message : String(err))
            );
        }
    }

    /**
     * The view sends the graph it is currently showing: the filters on screen
     * are the question, so the file must answer that question and not the full
     * graph. The host still owns formatting, settings and the save dialog.
     */
    private async handleExportGraphFormat(payload: unknown): Promise<void> {
        try {
            await vscode.commands.executeCommand('auraVisualizer.exportGraphFormat', payload);
        } catch (err) {
            vscode.window.showErrorMessage(
                'Aura: Failed to export the graph: ' + (err instanceof Error ? err.message : String(err))
            );
        }
    }

    private async handleExportImageData(dataUrl: string): Promise<void> {
        try {
            const comma = dataUrl.indexOf(',');
            if (comma < 0) throw new Error('Invalid PNG data URL');
            const data = Buffer.from(dataUrl.slice(comma + 1), 'base64');
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            await saveBinary('Graph image', data, `aura-graph-${stamp}.png`, { PNG: ['png'] });
        } catch (err) {
            void vscode.window.showErrorMessage(
                'Aura: Failed to save PNG: ' + (err instanceof Error ? err.message : String(err))
            );
        }
    }

    // ============================================================
    // Node notes (annotations) — .aura/annotations.json
    // ============================================================

    /** Push the current note map to the webview (safe when not ready yet). */
    public async sendAnnotations(): Promise<void> {
        const notes = await this.loadAnnotations();
        this.panel?.webview.postMessage({ type: 'annotations', payload: { notes } });
    }

    // ============================================================
    // Architecture rules — .aura/arch-rules.json
    // ============================================================

    private archRulesFileUri(): vscode.Uri | undefined {
        const ws = vscode.workspace.workspaceFolders?.[0];
        return ws ? vscode.Uri.joinPath(ws.uri, ...ARCH_RULES_FILE.split('/')) : undefined;
    }

    private async sendArchRules(): Promise<void> {
        const file = this.archRulesFileUri();
        if (!file) {
            this.panel?.webview.postMessage({ type: 'archRules', payload: { text: '', exists: false } });
            return;
        }
        try {
            const buf = await vscode.workspace.fs.readFile(file);
            this.panel?.webview.postMessage({
                type: 'archRules',
                payload: { text: Buffer.from(buf).toString('utf-8'), exists: true },
            });
        } catch {
            this.panel?.webview.postMessage({ type: 'archRules', payload: { text: '', exists: false } });
        }
    }

    private async handleSaveArchRules(text: string): Promise<void> {
        const ws = vscode.workspace.workspaceFolders?.[0];
        const file = this.archRulesFileUri();
        if (!ws || !file) {
            this.panel?.webview.postMessage({
                type: 'archRulesError',
                payload: { message: 'Open a workspace folder before editing architecture rules.' },
            });
            return;
        }
        const normalized = text.trim() ? text : '{}\n';
        try {
            parseArchRules(normalized);
            await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(ws.uri, '.aura'));
            await vscode.workspace.fs.writeFile(file, Buffer.from(normalized, 'utf-8'));
            this.panel?.webview.postMessage({ type: 'archRulesSaved', payload: { text: normalized } });
            // Side file only: re-evaluate, no re-parse.
            void vscode.commands.executeCommand('auraVisualizer.reloadArchRules');
        } catch (err) {
            this.panel?.webview.postMessage({
                type: 'archRulesError',
                payload: { message: err instanceof Error ? err.message : String(err) },
            });
        }
    }

    // ============================================================
    // Dead-code exemption rules — .aura/dead-code.json
    // ============================================================

    private deadCodeRulesFileUri(): vscode.Uri | undefined {
        const ws = vscode.workspace.workspaceFolders?.[0];
        return ws ? vscode.Uri.joinPath(ws.uri, '.aura', 'dead-code.json') : undefined;
    }

    private async sendDeadCodeRules(): Promise<void> {
        const file = this.deadCodeRulesFileUri();
        if (!file) {
            this.panel?.webview.postMessage({ type: 'deadCodeRules', payload: { text: '', exists: false } });
            return;
        }
        try {
            const buf = await vscode.workspace.fs.readFile(file);
            this.panel?.webview.postMessage({ type: 'deadCodeRules', payload: { text: Buffer.from(buf).toString('utf-8'), exists: true } });
        } catch {
            this.panel?.webview.postMessage({ type: 'deadCodeRules', payload: { text: '', exists: false } });
        }
    }

    private async handleSaveDeadCodeRules(text: string): Promise<void> {
        const ws = vscode.workspace.workspaceFolders?.[0];
        const file = this.deadCodeRulesFileUri();
        if (!ws || !file) {
            this.panel?.webview.postMessage({ type: 'deadCodeRulesError', payload: { message: 'Open a workspace folder before editing dead-code rules.' } });
            return;
        }
        const normalized = text.trim() ? text : '{\n  "rules": []\n}';
        try {
            parseDeadCodeRules(normalized);
            await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(ws.uri, '.aura'));
            await vscode.workspace.fs.writeFile(file, Buffer.from(normalized, 'utf-8'));
            this.panel?.webview.postMessage({ type: 'deadCodeRulesSaved', payload: { text: normalized } });
            void vscode.commands.executeCommand('auraVisualizer.refresh');
        } catch (err) {
            this.panel?.webview.postMessage({
                type: 'deadCodeRulesError',
                payload: { message: err instanceof Error ? err.message : String(err) }
            });
        }
    }

    private annotationsFileUri(): vscode.Uri | undefined {
        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws) return undefined;
        return vscode.Uri.joinPath(ws.uri, '.aura', 'annotations.json');
    }

    private async loadAnnotations(): Promise<AnnotationMap> {
        const file = this.annotationsFileUri();
        if (!file) return {};
        try {
            const buf = await vscode.workspace.fs.readFile(file);
            return parseAnnotations(Buffer.from(buf).toString('utf-8'));
        } catch {
            return {}; // File not created yet — no notes.
        }
    }

    private async persistAnnotations(map: AnnotationMap): Promise<void> {
        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws) return;
        const dir = vscode.Uri.joinPath(ws.uri, '.aura');
        await vscode.workspace.fs.createDirectory(dir);
        await vscode.workspace.fs.writeFile(
            vscode.Uri.joinPath(dir, 'annotations.json'),
            Buffer.from(serializeAnnotations(map), 'utf-8')
        );
    }

    private async handleSaveNote(path: string, text: string, color?: string): Promise<void> {
        try {
            const map = withNote(await this.loadAnnotations(), path, text, color);
            await this.persistAnnotations(map);
            await this.sendAnnotations();
        } catch (err) {
            console.error('[aura] saveNote failed:', err);
        }
    }

    private async handleDeleteNote(path: string): Promise<void> {
        try {
            const map = withoutNote(await this.loadAnnotations(), path);
            await this.persistAnnotations(map);
            await this.sendAnnotations();
        } catch (err) {
            console.error('[aura] deleteNote failed:', err);
        }
    }

    // ============================================================
    // Warp points (camera bookmarks) — .aura/warps.json
    // ============================================================

    /** Push the current warp list to the webview (safe when not ready yet). */
    public async sendWarps(): Promise<void> {
        const warps = await this.loadWarps();
        this.panel?.webview.postMessage({ type: 'warps', payload: { warps } });
    }

    private warpsFileUri(): vscode.Uri | undefined {
        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws) return undefined;
        return vscode.Uri.joinPath(ws.uri, '.aura', 'warps.json');
    }

    private async loadWarps(): Promise<WarpList> {
        const file = this.warpsFileUri();
        if (!file) return [];
        try {
            const buf = await vscode.workspace.fs.readFile(file);
            return parseWarps(Buffer.from(buf).toString('utf-8'));
        } catch {
            return []; // File not created yet — no warps.
        }
    }

    private async persistWarps(list: WarpList): Promise<void> {
        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws) return;
        const dir = vscode.Uri.joinPath(ws.uri, '.aura');
        await vscode.workspace.fs.createDirectory(dir);
        await vscode.workspace.fs.writeFile(
            vscode.Uri.joinPath(dir, 'warps.json'),
            Buffer.from(serializeWarps(list), 'utf-8')
        );
    }

    private async handleSaveWarp(payload: unknown): Promise<void> {
        try {
            const current = await this.loadWarps();
            // An update merges over the stored warp: a caller that omits a
            // field means "unchanged", not "reset it".
            const id = (payload as { id?: string } | null)?.id;
            const existing = id ? current.find(w => w.id === id) : undefined;
            const warp = makeWarp(existing ? mergeWarpUpdate(existing, payload) : payload);
            if (!warp) return; // Unusable pose (missing coordinates) — ignore.
            const list = upsertWarp(current, warp);
            await this.persistWarps(list);
            await this.sendWarps();
        } catch (err) {
            console.error('[aura] saveWarp failed:', err);
        }
    }

    private async handleDeleteWarp(id: string): Promise<void> {
        try {
            const list = removeWarp(await this.loadWarps(), id);
            await this.persistWarps(list);
            await this.sendWarps();
        } catch (err) {
            console.error('[aura] deleteWarp failed:', err);
        }
    }

    // ============================================================
    // Function flowcharts — on-demand, computed in the analyzer worker
    // ============================================================

    /** mtime-aware cache — a flowchart is only recomputed when the file changed. */
    private flowCache = new Map<string, { mtimeMs: number; flow: FunctionFlow | null }>();

    private async handleFlowRequest(fileId: string, line: number, language: string): Promise<void> {
        let flow: FunctionFlow | null = null;
        let error: string | undefined;
        try {
            flow = await this.runFlowRequest(fileId, line, language);
        } catch (err) {
            error = err instanceof Error ? err.message : String(err);
            console.error('[aura] requestFlow failed:', err);
        }
        this.panel?.webview.postMessage({ type: 'flowData', payload: { fileId, line, flow, error } });
    }

    private async runFlowRequest(fileId: string, line: number, language: string): Promise<FunctionFlow | null> {
        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws || fileId.includes('..')) return null;
        const filePath = path.join(ws.uri.fsPath, fileId);

        let mtimeMs = 0;
        try {
            mtimeMs = (await vscode.workspace.fs.stat(vscode.Uri.file(filePath))).mtime;
        } catch {
            return null; // file gone
        }

        const key = filePath + '\u0000' + line;
        const cached = this.flowCache.get(key);
        if (cached && cached.mtimeMs === mtimeMs) return cached.flow;

        const flow = await this.runFlowInWorker(filePath, language, line);

        if (this.flowCache.size >= 200) {
            const oldest = this.flowCache.keys().next().value;
            if (oldest !== undefined) this.flowCache.delete(oldest);
        }
        this.flowCache.set(key, { mtimeMs, flow });
        return flow;
    }

    private runFlowInWorker(filePath: string, language: string, line: number): Promise<FunctionFlow | null> {
        return new Promise((resolve, reject) => {
            const workerPath = path.join(this.extensionUri.fsPath, 'out', 'analyzer-worker.js');
            const worker = new Worker(workerPath, {
                // Don't inherit the debugger's --inspect flag: worker_threads copy
                // process.execArgv, so under the extension debugger they try to
                // attach to the inspector and hang the extension host.
                execArgv: [],
                workerData: { flowRequest: { filePath, language, line } },
            });
            worker.on('message', (msg: { flow?: FunctionFlow | null; error?: string }) => {
                if (msg.error) reject(new Error(msg.error));
                else resolve(msg.flow ?? null);
                worker.terminate();
            });
            worker.on('error', (err) => {
                reject(err);
                worker.terminate();
            });
            worker.on('exit', (code) => {
                if (code !== 0) reject(new Error(`Flow worker exited with code ${code}`));
            });
        });
    }

    public sendGraphData(data: GraphData): void {
        this.attachCommunities(data);
        this.attachImportedMetrics(data);
        this.pendingData = data;
        // A new dataset rebuilds the ForceGraph3D instance — graph-dependent
        // messages must wait for the next `graphRendered` handshake.
        this.graphReady = false;
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'graphData', payload: data });
        }
    }

    /** Deliver the graph-dependent messages that were queued before a render. */
    private flushGraphActions(): void {
        if (!this.panel || !this.webviewReady) return;
        if (this.pendingFollowEditor) {
            this.panel.webview.postMessage({ type: 'followEditor', payload: { nodeId: this.pendingFollowEditor } });
            this.pendingFollowEditor = undefined;
        }
        if (this.pendingNodeFocus) {
            this.panel.webview.postMessage({ type: 'focusNode', payload: this.pendingNodeFocus });
            this.pendingNodeFocus = undefined;
        }
        if (this.pendingBlastRadius) {
            this.panel.webview.postMessage({ type: 'blastRadius', payload: { nodeIds: this.pendingBlastRadius } });
            this.pendingBlastRadius = undefined;
        }
        if (this.pendingCaptureWarp) {
            this.panel.webview.postMessage({ type: 'captureWarp' });
            this.pendingCaptureWarp = false;
        }
        if (this.pendingViewLink) {
            this.panel.webview.postMessage({ type: 'applyViewLink', payload: this.pendingViewLink });
            this.pendingViewLink = undefined;
        }
        if (this.pendingReview) {
            this.panel.webview.postMessage({ type: 'reviewBranch', payload: this.pendingReview });
            this.pendingReview = undefined;
        }
        if (this.pendingSymbolFocus) {
            this.panel.webview.postMessage({ type: 'focusSymbolInGraph', payload: this.pendingSymbolFocus });
            this.pendingSymbolFocus = undefined;
        }
        if (this.pendingShowInTab) {
            this.panel.webview.postMessage({ type: 'showInTab', payload: this.pendingShowInTab });
            this.pendingShowInTab = undefined;
        }
        this.flushPendingFlow();
    }

    /** A flowchart request only needs the webview scripts — no 3D graph. */
    private flushPendingFlow(): void {
        if (!this.panel || !this.webviewReady || !this.pendingFlow) return;
        this.panel.webview.postMessage({ type: 'openFlow', payload: this.pendingFlow });
        this.pendingFlow = undefined;
    }

    /**
     * Push only the architecture annotations after a rules/baseline edit.
     *
     * A full `graphData` message destroys and rebuilds the ForceGraph3D instance:
     * the force layout restarts and the camera snaps back to its default framing.
     * Evaluation only changes `layer` / `archViolations` / `archViolation`, so the
     * webview can patch those in place and keep camera + node positions intact.
     */
    public sendArchUpdate(data: GraphData): void {
        if (!this.webviewReady) return; // pendingData already carries the same (mutated) objects
        const nodes: { id: string; layer?: string; archViolations?: number }[] = [];
        for (const node of data.nodes) {
            if (node.layer === undefined && !node.archViolations) continue;
            const entry: { id: string; layer?: string; archViolations?: number } = { id: node.id };
            if (node.layer !== undefined) entry.layer = node.layer;
            if (node.archViolations) entry.archViolations = node.archViolations;
            nodes.push(entry);
        }
        const links: { source: string; target: string; type: string; archViolation: NonNullable<GraphLink['archViolation']> }[] = [];
        for (const link of data.links) {
            if (!link.archViolation) continue;
            links.push({
                source: link.source,
                target: link.target,
                type: link.type,
                archViolation: link.archViolation,
            });
        }
        this.panel?.webview.postMessage({
            type: 'archUpdate',
            payload: {
                arch: data.meta.arch ?? null,
                archError: data.meta.archError ?? null,
                nodes,
                links,
            },
        });
    }

    /** Every graph snapshot sent to the webview carries the DB's community snapshot. */
    private attachCommunities(data: GraphData): void {
        const db = this.getGraphDB();
        if (!db) return;
        try {
            data.meta.communities = db.getCommunitySnapshot();
        } catch (err) {
            console.warn('[aura] community snapshot failed:', err);
        }
    }

    /**
     * Imported columns from `.aura/metrics.json`.
     *
     * Re-attached on every graph send, so a re-analysis never loses a column
     * that does not live in the database — and removed from the nodes when the
     * file is gone, so yesterday's numbers never linger.
     */
    private attachImportedMetrics(data: GraphData): void {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root) return;
        try {
            const document = readMetrics(root);
            const summary = applyImportedMetrics(data.nodes, document);
            if (document && summary.columns.length > 0) data.meta.importedMetrics = summary;
            else delete data.meta.importedMetrics;
        } catch (err) {
            console.warn('[aura] imported metrics failed:', err);
        }
    }

    /**
     * Push the imported columns without re-sending the graph: a full
     * `graphData` message rebuilds the ForceGraph3D instance and resets the
     * camera, which is far too much for "I just imported coverage".
     */
    public sendImportedMetrics(): void {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const document = root ? readMetrics(root) : null;
        let summary = null;
        if (this.pendingData) {
            summary = applyImportedMetrics(this.pendingData.nodes, document);
            if (document && summary.columns.length > 0) this.pendingData.meta.importedMetrics = summary;
            else delete this.pendingData.meta.importedMetrics;
        }
        this.panel?.webview.postMessage({
            type: 'importedMetrics',
            payload: { summary, rows: document ? document.rows : {} },
        });
    }

    private attachDeltaCommunities(delta: Record<string, unknown>): void {
        const meta = delta.meta as GraphMeta | undefined;
        if (!meta) return;
        const db = this.getGraphDB();
        if (!db) return;
        try {
            meta.communities = db.getCommunitySnapshot();
        } catch (err) {
            console.warn('[aura] community snapshot failed:', err);
        }
    }

    private sendSavedViewState(): void {
        const state = this.workspaceState.get(WebviewProvider.VIEW_STATE_KEY);
        if (state) {
            this.panel?.webview.postMessage({ type: 'restoreViewState', payload: state });
        }
    }

    public sendGraphDelta(delta: Record<string, unknown>): void {
        this.attachDeltaCommunities(delta);
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'updateGraph', payload: delta });
        }
    }

    public sendProgress(phase: string, message: string): void {
        this.panel?.webview.postMessage({ type: 'progress', payload: { phase, message } });
    }

    public focusNode(nodeId: string, reveal: boolean = false): void {
        if (this.webviewReady && this.graphReady) {
            this.panel?.webview.postMessage({ type: 'focusNode', payload: { nodeId, reveal } });
        } else {
            this.pendingNodeFocus = { nodeId, reveal };
        }
    }

    /**
     * Switch the panel to one of the file tabs and select a file there. The
     * sidebar card's `◫ View in` uses it, so a file can be sent to the 3D
     * graph, the City or the Treemap without touching the panel first.
     */
    public showInTab(tab: 'graph' | 'city' | 'treemap', nodeId: string): void {
        if (this.webviewReady && this.graphReady) {
            this.panel?.webview.postMessage({ type: 'showInTab', payload: { tab, nodeId } });
        } else {
            this.pendingShowInTab = { tab, nodeId };
        }
    }

    /** Fly the camera to the active editor file (does not open the detail panel). */
    public followEditorFile(nodeId: string): void {
        if (this.webviewReady && this.graphReady) {
            this.panel?.webview.postMessage({ type: 'followEditor', payload: { nodeId } });
        } else {
            this.pendingFollowEditor = nodeId;
        }
    }

    /**
     * Open the flowchart of a function (used by the symbol CodeLens). The
     * webview answers with a `requestFlow` message, served by
     * {@link handleFlowRequest}.
     */
    public openFlow(nodeId: string, line: number, language: string, name?: string): void {
        const payload = { nodeId, line, language, name };
        if (this.webviewReady && this.graphReady) {
            this.panel?.webview.postMessage({ type: 'openFlow', payload });
        } else {
            this.pendingFlow = payload;
        }
    }

    /**
     * Open the warp capture modal on the live camera pose (palette command
     * "Aura: Add Warp Here"). Needs a rendered graph, so it is queued like the
     * other graph-dependent messages.
     */
    public captureWarpHere(): void {
        if (this.webviewReady && this.graphReady) {
            this.panel?.webview.postMessage({ type: 'captureWarp' });
        } else {
            this.pendingCaptureWarp = true;
        }
    }

    /** Switch the webview to the Risk tab without changing the graph. */
    public showRiskTab(): void {
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'showRiskTab' });
        } else {
            this.pendingShowRiskTab = true;
        }
    }

    /** Switch the webview to the Architecture tab without changing the graph. */
    public showArchTab(): void {
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'showArchTab' });
        } else {
            this.pendingShowArchTab = true;
        }
    }

    /**
     * Tab the webview last reported (`graph`, `risk`, `arch`, …). PNG capture is
     * only meaningful on `graph`; `undefined` means the webview never saved its
     * state, in which case the webview-side guard is the one that answers.
     */
    public getActiveTab(): string | undefined {
        const state = this.workspaceState.get<{ tab?: unknown }>(WebviewProvider.VIEW_STATE_KEY);
        return state && typeof state.tab === 'string' ? state.tab : undefined;
    }

    /** Reveal a file in the Architecture tab (expand its rule, scroll, flash). */
    public focusArchFile(nodeId: string): void {
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'archFocusFile', payload: { nodeId } });
        } else {
            this.pendingArchFocus = nodeId;
        }
    }

    /** Apply an AQL expression coming from @aura or a command. */
    public applyQueryFromHost(expr: string, mode: 'highlight' | 'filter' | 'select' = 'filter'): void {
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'applyQuery', payload: { expr, mode } });
        } else {
            this.pendingQuery = { expr, mode };
        }
    }

    /** Reveal a file in the Risk tab (expand its bucket, scroll to the row, flash it). */
    public focusRiskFile(nodeId: string): void {
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'riskFocusFile', payload: { nodeId } });
        } else {
            this.pendingFocus = nodeId;
        }
    }

    /**
     * Push fresh working-tree state. No-op when the webview is not ready yet —
     * the ready handler pulls the current state through the host accessors.
     */
    public sendWorkingTree(files: Record<string, string>): void {
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'workingTree', payload: { files } });
        }
    }

    public sendBlastRadius(nodeIds: string | string[]): void {
        const ids = (Array.isArray(nodeIds) ? nodeIds : [nodeIds]).filter(id => typeof id === 'string' && id);
        if (!ids.length) return;
        if (this.webviewReady && this.graphReady) {
            this.panel?.webview.postMessage({ type: 'blastRadius', payload: { nodeIds: ids } });
        } else {
            this.pendingBlastRadius = ids;
        }
    }

    /**
     * Ask the webview for its live share state (V3-06). Resolves `undefined`
     * when the panel is closed or does not answer, so the caller warns instead
     * of copying a stale link.
     */
    public requestViewLink(): Promise<Record<string, unknown> | undefined> {
        if (!this.panel || !this.webviewReady) return Promise.resolve(undefined);
        return new Promise(resolve => {
            this.viewLinkResolver = resolve;
            this.panel?.webview.postMessage({ type: 'requestViewLink' });
            setTimeout(() => {
                if (this.viewLinkResolver === resolve) {
                    this.viewLinkResolver = undefined;
                    resolve(undefined);
                }
            }, 1500);
        });
    }

    /** Apply a decoded deep link — queued until the next `graphRendered`. */
    public applyViewLink(payload: ViewLinkPayload): void {
        if (!this.panel || !this.webviewReady || !this.graphReady) {
            this.pendingViewLink = payload;
            return;
        }
        this.panel.webview.postMessage({ type: 'applyViewLink', payload });
    }

    /** Show the branch-review strip and drive the compare sliders. */
    public reviewBranch(payload: BranchReviewPayload): void {
        if (!this.panel || !this.webviewReady || !this.graphReady) {
            this.pendingReview = payload;
            return;
        }
        this.panel.webview.postMessage({ type: 'reviewBranch', payload });
    }

    /** Reveal a file, explode it and mark one of its symbols (V3-09). */
    public focusSymbolInGraph(fileId: string, symbolName: string): void {
        if (!fileId) return;
        if (!this.panel || !this.webviewReady || !this.graphReady) {
            this.pendingSymbolFocus = { fileId, symbolName };
            return;
        }
        this.panel.webview.postMessage({ type: 'focusSymbolInGraph', payload: { fileId, symbolName } });
    }

    /** Ask the webview to capture the current graph as a PNG. */
    public captureGraphImage(options: { scale: number; background: 'current' | 'transparent'; watermark: boolean }): void {
        if (!this.webviewReady) {
            void vscode.window.showWarningMessage('Aura: Open the graph before exporting a PNG.');
            return;
        }
        this.panel?.webview.postMessage({ type: 'captureGraphImage', payload: options });
    }

    public sendFilterDirs(dirs: string[]): void {
        this.panel?.webview.postMessage({ type: 'filterDirs', payload: { dirs } });
    }

    public sendRefreshComplete(): void {
        this.panel?.webview.postMessage({ type: 'refreshComplete' });
    }

    public sendSettings(_settings?: Record<string, unknown>): void {
        try {
            const config = vscode.workspace.getConfiguration('auraVisualizer');
            this.panel?.webview.postMessage({
                type: 'graphConfig',
                payload: {
                    linkStyle: config.get<string>('linkStyle', 'straight'),
                    linkCurvature: config.get<number>('linkCurvature', 0.25),
                    selectedNodeEffect: config.get<string>('selectedNodeEffect', 'glow'),
                    bloomStrength: config.get<number>('bloomStrength', 1.2),
                    bloomRadius: config.get<number>('bloomRadius', 0.6),
                    bloomThreshold: config.get<number>('bloomThreshold', 0.0),
                    riskWindow: normalizeRiskWindow(config.get<number>('riskWindow', 90)),
                    riskCentrality: config.get<boolean>('riskCentrality', false) === true,
                    complexityTrendThreshold: clampNumber(config.get<number>('complexityTrendThreshold', 0.5), 0, 20, 0.5),
                    rotateSpeed: normalizeRotateSpeed(config.get<number>('rotateSpeed', 1)),
                    flightSpeed: clampNumber(config.get<number>('flightSpeed', 1), 0.25, 4, 1),
                    flightSmoothing: clampNumber(config.get<number>('flightSmoothing', 0.12), 0.02, 0.5, 0.12),
                    mouseSensitivity: clampNumber(config.get<number>('mouseSensitivity', 0.0022), 0.0005, 0.01, 0.0022),
                    invertY: config.get<boolean>('invertY', false) === true,
                    gamepadEnabled: config.get<boolean>('gamepadEnabled', true) !== false,
                    codeLens: config.get<boolean>('codeLens', true) !== false,
                    hover: config.get<boolean>('hover', true) !== false,
                    autoRefresh: config.get<boolean>('autoRefresh', true),
                    followEditor: config.get<boolean>('followEditor', true),
                    mermaidNodeLimit: Math.round(clampNumber(config.get<number>('mermaidNodeLimit', 300), 0, 5000, 300)),
                    mermaidEdgeLimit: Math.round(clampNumber(config.get<number>('mermaidEdgeLimit', 500), 0, 20000, 500)),
                    graphClusters: config.get<string>('graphClusters', 'first-level') === 'full' ? 'full' : 'first-level',
                    graphmlGroups: config.get<string>('graphmlGroups', 'attribute') === 'nested' ? 'nested' : 'attribute',
                }
            });
        } catch { /* ignore */ }
    }

    public sendTheme(kind: vscode.ColorThemeKind): void {
        this.panel?.webview.postMessage({
            type: 'themeChanged',
            payload: { kind }
        });
    }

    public sendHistoryIndex(index: unknown): void {
        this.pendingHistoryIndex = index;
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'historyIndex', payload: index });
        }
    }

    public sendHistoryProgress(scanned: number, total: number): void {
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'historyProgress', payload: { scanned, total } });
        }
    }

    public sendHistoryDelta(delta: unknown): void {
        if (this.webviewReady) {
            this.panel?.webview.postMessage({ type: 'historyDelta', payload: delta });
        } else {
            this.pendingDeltas.push(delta);
        }
    }

    public get isVisible(): boolean {
        return this.panel?.visible ?? false;
    }

    /** True as soon as the panel exists, even when another editor tab is active. */
    public get isOpen(): boolean {
        return this.panel !== undefined;
    }

    public dispose(): void {
        this.panel?.dispose();
    }

    private buildAuraConfig(): string {
        try {
            const config = vscode.workspace.getConfiguration('auraVisualizer');
            return JSON.stringify({
                linkStyle: config.get<string>('linkStyle', 'straight'),
                linkCurvature: config.get<number>('linkCurvature', 0.25),
                selectedNodeEffect: config.get<string>('selectedNodeEffect', 'glow'),
                bloomStrength: config.get<number>('bloomStrength', 1.2),
                bloomRadius: config.get<number>('bloomRadius', 0.6),
                bloomThreshold: config.get<number>('bloomThreshold', 0.0),
                riskWindow: normalizeRiskWindow(config.get<number>('riskWindow', 90)),
                riskCentrality: config.get<boolean>('riskCentrality', false) === true,
                complexityTrendThreshold: clampNumber(config.get<number>('complexityTrendThreshold', 0.5), 0, 20, 0.5),
                rotateSpeed: normalizeRotateSpeed(config.get<number>('rotateSpeed', 1)),
                flightSpeed: clampNumber(config.get<number>('flightSpeed', 1), 0.25, 4, 1),
                flightSmoothing: clampNumber(config.get<number>('flightSmoothing', 0.12), 0.02, 0.5, 0.12),
                mouseSensitivity: clampNumber(config.get<number>('mouseSensitivity', 0.0022), 0.0005, 0.01, 0.0022),
                invertY: config.get<boolean>('invertY', false) === true,
                gamepadEnabled: config.get<boolean>('gamepadEnabled', true) !== false,
                codeLens: config.get<boolean>('codeLens', true) !== false,
                hover: config.get<boolean>('hover', true) !== false,
                autoRefresh: config.get<boolean>('autoRefresh', true),
                followEditor: config.get<boolean>('followEditor', true),
                edgeClickSelect: config.get<boolean>('edgeClickSelect', true) !== false,
                breadcrumbs: config.get<boolean>('breadcrumbs', false) === true,
                focusDistance: clampNumber(config.get<number>('focusDistance', 120), 40, 400, 120),
            });
        } catch { return '{}'; }
    }

    private getHtmlContent(webview: vscode.Webview): string {
        const webviewPath = path.join('out', 'webview');

        // Read version from package.json
        const pkgPath = path.join(this.extensionUri.fsPath, 'package.json');
        let version = '1.0.0';
        try {
            const pkg = require(pkgPath);
            version = pkg.version || version;
        } catch { /* fallback */ }

        const styleUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'css', 'style.css')
        );
        const appUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'app.js')
        );
        const configUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'graph-config.js')
        );
        const queryUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'query.js')
        );
        const statusUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'status-bar.js')
        );
        const structureUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'structure.js')
        );
        const riskUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'risk-core.js')
        );
        const archCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'arch-core.js')
        );
        const archPanelUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'arch.js')
        );
        const deadCodeCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'dead-code-core.js')
        );
        const deadCodeEditorUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'dead-code.js')
        );
        const flightCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'flight-core.js')
        );
        const cochangeCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'cochange-core.js')
        );
        const trendCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'trend-core.js')
        );
        const trendUiUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'trend-ui.js')
        );
        const flightUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'flight.js')
        );
        const flowUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'flow.js')
        );
        const viewsUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'views.js')
        );
        const warpsUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'warps.js')
        );
        const timelineUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'timeline.js')
        );
        const riskMapUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'risk.js')
        );
        const detailUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'detail.js')
        );
        const queryUiUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'query-ui.js')
        );
        const exportUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'export.js')
        );
        const exportMenuUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'export-menu.js')
        );
        const spritesUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'sprites.js')
        );
        const seedCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'seed-core.js')
        );
        const cityCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'city-core.js')
        );
        const cityMinimapUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'city-minimap.js')
        );
        const cityUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'city.js')
        );
        const panelsUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'panels.js')
        );
        const forceGraphUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'lib', '3d-force-graph.min.js')
        );
        const breadcrumbCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'breadcrumb-core.js')
        );
        const shallowCoreUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'shallow-core.js')
        );
        const breadcrumbsUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'js', 'breadcrumbs.js')
        );
        const threeUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, webviewPath, 'lib', 'three.global.js')
        );

        const nonce = getNonce();

        // Build AURA_CONFIG injected before any script runs
        const auraConfig = this.buildAuraConfig();

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' 'unsafe-eval' ${webview.cspSource}; img-src ${webview.cspSource} data:; font-src ${webview.cspSource};">
    <link rel="stylesheet" href="${styleUri}">
    <title>Aura — 3D Visualizer</title>
</head>
<body>
    <div id="app-layout">
        <!-- Top Bar -->
        <header id="top-bar">
            <div class="top-bar-left">
                <div id="logo">
                    <span class="logo-icon">✦</span>
                    <span class="logo-text">AURA</span>
                    <span class="logo-version">v${version}</span>
                </div>
            </div>
            <div class="top-bar-center">
                <div id="search-container">
                    <span class="search-icon">⌕</span>
                    <input type="text" id="search-input" placeholder="Search" autocomplete="off" title="Search a file or a symbol (3D Graph and City tabs)">
                    <div id="search-results" class="hidden"></div>
                </div>
            </div>
            <div class="top-bar-right">
                <div id="stats-bar">
                    <span class="stat" id="stat-files">0 files</span>
                    <span class="stat-separator">·</span>
                    <span class="stat" id="stat-links">0 links</span>
                    <span class="stat-separator hidden" id="stat-resolution-separator">·</span>
                    <span class="stat stat-warn hidden" id="stat-resolution" role="button" tabindex="0" title="What the analysis could not read, parse or resolve — click for the resolution report">⚠ coverage</span>
                </div>
                <button id="btn-refresh" class="top-btn" title="Refresh analysis">🔄 Refresh</button>
                <button id="btn-help" class="top-btn" title="Help & shortcuts">❓ Help</button>
                <button id="settings-toggle" type="button" class="top-btn" title="Aura settings">⚙️</button>
            </div>
        </header>

        <!-- Tab Bar -->
        <nav id="tab-bar">
            <button class="tab-btn active" data-tab="graph">✦ 3D Graph</button>
            <button class="tab-btn" data-tab="treemap">🗺️ Treemap</button>
            <button class="tab-btn" data-tab="city">🏙️ City</button>
            <button class="tab-btn" data-tab="dsm">🗑️ Matrix</button>
            <button class="tab-btn" data-tab="chord">🎵 Chord</button>
            <button class="tab-btn" data-tab="metrics">📊 Metrics</button>
            <button class="tab-btn" data-tab="timeline">📈 Timeline</button>
            <button class="tab-btn" data-tab="table">📋 Table</button>
            <button class="tab-btn" data-tab="risk">🛡️ Risk</button>
            <button class="tab-btn" data-tab="arch">🏛️ Architecture</button>
            <button class="tab-btn" data-tab="coupling">🔗 Co-change</button>
        </nav>

        <!-- Middle Row: Explorer + Graph + Detail -->
        <div id="middle-row" class="tab-content active" data-tab="graph">
            <!-- The graph's own bar, same shell as every other tab. It must stay
                 OUT of #graph-container: the renderer clears that node's innerHTML
                 when it mounts. -->
            <div id="graph-bar" class="view-toolbar">
                <button id="btn-toggle-explorer" class="view-action" title="Files and folders of this repository">☰ Files</button>
                <div class="view-bar-actions">
                    <!-- Query · Map · Warps open a floating palette: one group. The
                         applied-query chip sits on its button's left, so the row
                         starts with the query when one is active. -->
                    <span id="query-chip" class="query-chip hidden">
                        <button id="query-chip-open" type="button" class="view-action query-chip-main" title="Open the query palette"></button>
                        <button id="query-chip-clear" type="button" class="view-action query-chip-x" title="Clear the query">✕</button>
                    </span>
                    <button id="qb-toggle" class="view-action" title="Query palette (Ctrl+K)">🔍 Query</button>
                    <button id="btn-minimap" class="view-action" title="Toggle minimap">🗺️ Map</button>
                    <button id="btn-warps-panel" class="view-action" title="Warp points — named camera bookmarks">🌀 Warps</button>
                    <span class="view-bar-sep" aria-hidden="true"></span>
                    <button id="btn-follow-editor" class="view-action" aria-pressed="true" title="Follow editor (on) — camera flies to the active file">👁 Follow</button>
                    <button id="graph-export" type="button" class="view-action" data-export-tab="graph" title="Export what this view can produce">📤 Export</button>
                    <button id="btn-copy-link" class="view-action" title="Copy a vscode:// link that reopens this exact view — tab, filters, camera and query">🔗 Link</button>
                </div>
            </div>
            <!-- Branch review summary (V3-07) — driven by git, over the graph -->
            <div id="review-bar" class="hidden">
                <span class="review-label" id="review-label">main...HEAD</span>
                <span class="review-stat" id="review-files">0 files</span>
                <span class="review-stat" id="review-lines">+0 −0</span>
                <span class="review-stat hidden" id="review-delta"></span>
                <button id="review-blast" class="review-btn" title="Blast radius from every file the branch touched">💥 Blast</button>
                <button id="review-compare" class="review-btn" title="Load the branch diff in Compare mode">⇄ Compare</button>
                <button id="review-close" class="review-btn" title="Close the review summary">✕</button>
            </div>

            <!-- Navigation trail (V3-12) — one chip per visited place -->
            <div id="breadcrumb-bar" class="hidden">
                <button id="breadcrumb-back" class="breadcrumb-btn" title="Back to the previous place (Backspace)">⟵</button>
                <div id="breadcrumb-trail" class="breadcrumb-trail"></div>
                <button id="breadcrumb-clear" class="breadcrumb-btn" title="Clear the trail">✕</button>
            </div>

            <!-- Explorer Panel -->
            <aside id="explorer-panel" class="collapsed">
                <div class="explorer-header"><h3>Files</h3><span class="explorer-btns"><button id="explorer-all" title="Check all">All</button><button id="explorer-none" title="Uncheck all">None</button></span></div>
                <div id="explorer-tree" class="explorer-tree"></div>
            </aside>

            <!-- 3D Graph Container — the renderer owns its content. -->
            <div id="graph-container"></div>

            <!-- Loading Overlay (outside graph-container so it survives graph init) -->
            <div id="loading-overlay">
                <div class="loading-content">
                    <div class="loading-logo">
                        <span class="loading-logo-icon">✦</span>
                        <span class="loading-logo-text">AURA</span>
                    </div>
                    <div class="loading-progress-bar">
                        <div class="loading-progress-fill" id="loading-progress-fill"></div>
                    </div>
                    <p class="loading-status" id="loading-status">Analyzing codebase...</p>
                </div>
            </div>

            <!-- Detail Panel -->
            <aside id="detail-panel" class="collapsed">
        <div class="panel-header">
            <div class="panel-file-icon" id="panel-icon">📄</div>
            <div class="panel-file-info">
                <h2 id="panel-filename">—</h2>
                <span id="panel-path" class="panel-path">—</span>
            </div>
            <button id="panel-close" class="panel-close">✕</button>
        </div>
        <div class="panel-actions" id="panel-actions">
            <button id="panel-city" type="button" class="top-btn panel-action-btn" data-open-in-tab="graph" title="Show this file in another view — City or Treemap">◫ View in</button>
        </div>
        <details class="panel-section panel-collapsible" id="overview-section" open>
            <summary class="panel-section-header">
                <span class="panel-section-heading">📋 File details</span>
            </summary>
            <div class="panel-section-body">
                <div class="panel-grid">
                    <div class="panel-metric">
                        <span class="metric-label">Language</span>
                        <span class="metric-value" id="panel-language">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Folder</span>
                        <span class="metric-value" id="panel-group">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Community</span>
                        <span class="metric-value" id="panel-community">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Layer</span>
                        <span class="metric-value" id="panel-layer">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Lines</span>
                        <span class="metric-value" id="panel-loc">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Size</span>
                        <span class="metric-value" id="panel-size">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Modified</span>
                        <span class="metric-value" id="panel-mtime">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Git</span>
                        <span class="metric-value" id="panel-git">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Fan-out</span>
                        <span class="metric-value" id="panel-fanout">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Fan-in</span>
                        <span class="metric-value" id="panel-fanin">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Complexity</span>
                        <span class="metric-value" id="panel-complexity">—</span>
                    </div>
                    <div class="panel-metric" title="PageRank centrality over the structural file graph">
                        <span class="metric-label">Centrality</span>
                        <span class="metric-value" id="panel-centrality">—</span>
                    </div>
                    <div class="panel-metric">
                        <span class="metric-label">Symbols</span>
                        <span class="metric-value" id="panel-symbols-count">—</span>
                    </div>
                </div>
                <div class="section-subblock" id="ai-actions-section">
                    <h4>✨ Ask Aura</h4>
                    <div class="ai-actions">
                        <button id="ai-explain" type="button" class="ai-action-btn">Explain file</button>
                        <button id="ai-impact" type="button" class="ai-action-btn">Impact</button>
                        <button id="ai-plan" type="button" class="ai-action-btn">Refactor plan</button>
                        <button id="ai-tests" type="button" class="ai-action-btn">Tests first</button>
                    </div>
                </div>
                <div class="section-subblock" id="note-section">
                    <h4>📝 Note <span id="note-stale-badge" class="note-stale-badge" style="display:none">⚠️ À revoir</span></h4>
                    <textarea id="note-input" rows="2" placeholder="Add a note for this file…" maxlength="2000"></textarea>
                    <div class="note-actions">
                        <span id="note-colors" class="note-colors"></span>
                        <span class="note-buttons">
                            <button id="note-review" class="note-btn note-btn-review" style="display:none" title="Mark this note as reviewed (keeps its text)">✓ Mark reviewed</button>
                            <button id="note-save" class="note-btn">Save</button>
                            <button id="note-delete" class="note-btn note-btn-delete" style="display:none">🗑 Delete</button>
                        </span>
                    </div>
                </div>
            </div>
        </details>
        <details class="panel-section panel-collapsible" id="arch-section" style="display:none" open>
            <summary class="panel-section-header">
                <span class="panel-section-heading">🏛️ Architecture</span>
                <span id="arch-count" class="count-badge">0</span>
            </summary>
            <div class="panel-section-body">
                <p id="panel-arch-layer" class="arch-detail-layer"></p>
                <ul id="panel-arch-list" class="panel-list arch-detail-list"></ul>
            </div>
        </details>
        <details class="panel-section panel-collapsible" id="symbols-section" style="display:none" open>
            <summary class="panel-section-header">
                <span class="panel-section-heading">Symbols</span>
                <span id="symbols-total" class="count-badge">0</span>
            </summary>
            <div class="panel-section-body">
                <div id="symbols-list" class="symbols-list"></div>
            </div>
        </details>
        <details class="panel-section panel-collapsible" id="symbol-cycles-section" style="display:none" open>
            <summary class="panel-section-header">
                <span class="panel-section-heading">🔄 Symbol cycles</span>
                <span id="symbol-cycles-count" class="count-badge">0</span>
            </summary>
            <div class="panel-section-body">
                <ul id="symbol-cycles-list" class="panel-list symbol-cycles-list"></ul>
            </div>
        </details>
        <details class="panel-section panel-collapsible" id="deps-section" open>
            <summary class="panel-section-header">
                <span class="panel-section-heading">Dependencies</span>
                <span id="deps-count" class="count-badge">0</span>
            </summary>
            <div class="panel-section-body">
                <ul id="panel-deps" class="panel-list"></ul>
            </div>
        </details>
        <details class="panel-section panel-collapsible" id="dependents-section" open>
            <summary class="panel-section-header">
                <span class="panel-section-heading">Dependents</span>
                <span id="dependents-count" class="count-badge">0</span>
            </summary>
            <div class="panel-section-body">
                <ul id="panel-dependents" class="panel-list"></ul>
            </div>
        </details>
        <details class="panel-section panel-collapsible" id="transitive-deps-section">
            <summary class="panel-section-header">
                <span class="panel-section-heading">🔗 Transitive imports</span>
                <span id="transitive-deps-count" class="count-badge">—</span>
            </summary>
            <div class="panel-section-body">
                <div class="transitive-summary" id="transitive-deps-summary">Expand to compute the transitive closure.</div>
                <div class="transitive-chain hidden" id="transitive-deps-chain"></div>
                <ul id="transitive-deps-list" class="panel-list transitive-list"></ul>
            </div>
        </details>
        <details class="panel-section panel-collapsible" id="transitive-dependents-section">
            <summary class="panel-section-header">
                <span class="panel-section-heading">📥 Transitive dependents</span>
                <span id="transitive-dependents-count" class="count-badge">—</span>
            </summary>
            <div class="panel-section-body">
                <div class="transitive-summary" id="transitive-dependents-summary">Expand to compute the transitive closure.</div>
                <div class="transitive-chain hidden" id="transitive-dependents-chain"></div>
                <ul id="transitive-dependents-list" class="panel-list transitive-list"></ul>
            </div>
        </details>
    </aside>
    </div><!-- /middle-row -->

    <!-- City View (V5-07) — 2.5D: files are buildings, districts are raised plates.
         Its own scene and camera: nothing is shared with the 3D graph tab. -->
    <div id="city-view" class="tab-content" data-tab="city">
        <div id="city-controls" class="view-toolbar">
            <label class="city-field" for="city-granularity" title="What each building stands for: a file, or a single function">Granularity
                <select id="city-granularity" class="view-select">
                    <option value="files" selected>files</option>
                    <option value="functions">functions</option>
                </select>
            </label>
            <label class="city-field" for="city-height" title="What the building height encodes">Height
                <select id="city-height" class="view-select">
                    <option value="cognitive" selected>cognitive</option>
                    <option value="complexity">complexity</option>
                    <option value="linesOfCode">lines</option>
                    <option value="fanIn">fan-in</option>
                    <option value="fanOut">fan-out</option>
                    <option value="pagerank">pagerank</option>
                    <option value="risk">risk</option>
                </select>
            </label>
            <label class="city-field" for="city-footprint" title="What the footprint (area share) encodes">Footprint
                <select id="city-footprint" class="view-select">
                    <option value="linesOfCode" selected>lines</option>
                    <option value="size">size</option>
                    <option value="fanIn">fan-in</option>
                    <option value="fanOut">fan-out</option>
                </select>
            </label>
            <label class="city-field" for="city-colour" title="What the building colour encodes">Colour
                <select id="city-colour" class="view-select">
                    <option value="height" selected>height</option>
                    <option value="risk">risk</option>
                    <option value="language">language</option>
                    <option value="layer">layer</option>
                    <option value="district">district</option>
                </select>
            </label>
            <label class="city-field" for="city-mapping" title="How the height metric becomes a building height">Mapping
                <select id="city-mapping" class="view-select">
                    <option value="quantiles" selected>5 tiers</option>
                    <option value="linear">linear</option>
                    <option value="threshold">threshold</option>
                </select>
            </label>
            <label class="city-field" for="city-districts" title="What groups files into districts">Districts
                <select id="city-districts" class="view-select">
                    <option value="group" selected>folders</option>
                    <option value="layer">layers</option>
                    <option value="community">communities</option>
                </select>
            </label>
            <div class="view-bar-actions">
                <button type="button" class="view-action query-open" data-query-tab="city" title="Query palette (Ctrl+K) — this view lists what the query matches">🔍 Query</button>
                <button id="city-minimap-toggle" type="button" class="view-action" title="Floating map — drag it anywhere">🗺️ Map</button>
                <button id="city-warps-toggle" type="button" class="view-action" title="Warp points — camera bookmarks for the City">🌀 Warps</button>
                <button id="city-export" type="button" class="view-action" data-export-tab="city" title="Export what this view can produce">📤 Export</button>
            </div>
        </div>
        <!-- Stage: the panel is anchored here, below the toolbar, exactly
             like #detail-panel sits under the 3D Graph toolbar. -->
        <div id="city-stage">
            <div id="city-canvas"></div>
            <!-- Bottom-left family: the legend sits over the status band in one
                 column, so neither has to guess the other's height. Outside
                 #city-canvas: the renderer owns that node. -->
            <div id="city-overlays">
            <div id="city-legend" class="view-legend">
                <div class="city-legend-row" id="city-legend-encoding">height = cognitive · footprint = lines</div>
                <div class="city-legend-row" id="city-legend-colour" hidden></div>
                <div class="city-legend-row"><span class="city-legend-swatch hot"></span><span id="city-legend-hot">top 20</span></div>
                <div class="city-legend-row"><span class="city-legend-swatch glass"></span>docs, data, config, assets — not ranked</div>
                <div class="city-legend-sep"></div>
                <div class="city-legend-row"><label class="city-legend-toggle" title="Draw district names on leader lines at the edge of the city"><input id="city-names" type="checkbox" checked> district names</label></div>
                <div class="city-legend-row"><label class="city-legend-toggle" title="Draw the #1…#N badges of the hot band"><input id="city-ranks" type="checkbox" checked> rank badges</label></div>
                <div class="city-legend-row"><label class="city-legend-toggle" title="Contact shadows (dropped above 1 500 buildings to keep the frame rate)"><input id="city-shadows" type="checkbox" checked> shadows</label></div>
            </div>
            <div id="city-hud" class="view-status">
                <span id="city-hud-meta">Click a building</span>
                <button id="city-hud-graph" type="button" title="Focus this file in the 3D Graph tab">⌖ Focus in graph</button>
            </div>
            </div>
            <aside id="city-side" aria-live="polite">
                <header id="city-side-head">
                    <div id="city-side-icon">📄</div>
                    <div id="city-side-info">
                        <h2 id="city-side-title">Building</h2>
                        <span id="city-side-path">—</span>
                    </div>
                    <button id="city-side-close" type="button" title="Close">✕</button>
                </header>
                <!-- Same action bar as #detail-panel: left-aligned icons, one
                     tooltip each. Static markup, so it survives the body being
                     re-rendered on every selection. -->
                <div id="city-side-actions" class="panel-actions">
                    <button type="button" class="top-btn panel-action-btn" data-city-action="open" title="Open this file in the editor — or double-click the building">↗ Open</button>
                    <button type="button" class="top-btn panel-action-btn" data-open-in-tab="city" title="Show this file in another view — 3D Graph or Treemap">◫ View in</button>
                </div>
                <div id="city-side-body"></div>
            </aside>
        </div>
        <!-- Floating map: same window as the graph's minimap, draggable and
             remembered. It lives inside the tab so it hides with the tab. -->
        <div id="city-minimap" class="float-window hidden">
            <div class="city-minimap-header float-window-header">
                <span class="float-window-title">🗺️ City map</span>
                <div class="float-window-actions">
                    <button id="city-minimap-reset" class="float-window-btn" title="Back to the initial framing">⟲</button>
                    <button id="city-minimap-close" class="float-window-btn" title="Close">✕</button>
                </div>
            </div>
            <canvas id="city-minimap-canvas" width="200" height="200"></canvas>
        </div>
        <!-- District bar: at the bottom, where the 3D Graph puts #filter-bar. -->
        <div id="city-crumbs" class="hidden"></div>
    </div>

    <!-- Metrics View -->
    <div id="metrics-view" class="tab-content" data-tab="metrics">
        <div class="view-toolbar metrics-toolbar">
            <h2>📊 Metrics</h2>
            <div class="metrics-toolbar-actions">
                    <button type="button" class="view-action query-open" data-query-tab="metrics" title="Query palette (Ctrl+K) — this view lists what the query matches">🔍 Query</button>
                <button type="button" class="view-action" data-export-tab="metrics" title="Export the summary as Markdown">📤 Export</button>
            </div>
        </div>
        <div id="metrics-body"></div>
    </div>

    <!-- Risk View -->
    <div id="risk-view" class="tab-content" data-tab="risk">
        <div class="view-toolbar risk-toolbar">
            <h2>🛡️ Codebase Risk Map</h2>
            <div class="risk-toolbar-actions">
                <button type="button" class="view-action query-open" data-query-tab="risk" title="Query palette (Ctrl+K) — this view lists what the query matches">🔍 Query</button>
                <label class="risk-window-label" for="risk-window" title="How much git history is used for churn and scoring">
                    History window
                    <select id="risk-window" class="view-select">
                        <option value="30">30 days</option>
                        <option value="90" selected>90 days</option>
                        <option value="365">365 days</option>
                    </select>
                </label>
                <button id="risk-ask-aura" type="button" class="view-action" title="Ask @aura for the top 3 actions on this Risk dashboard">✨ Ask Aura</button>
                <button id="risk-export" type="button" class="view-action" title="Export a Markdown report to .aura/risk-report.md">📤 Export</button>
            </div>
        </div>
        <div id="risk-content">
            <div class="risk-section" id="risk-health">
                <h3>Codebase Health</h3>
                <p id="risk-git-caption" class="risk-git-caption hidden"></p>
                <div class="risk-health-grid">
                    <div class="risk-health-metric">
                        <div class="risk-health-score" id="risk-health-score">—</div>
                        <div class="risk-health-label">Health score</div>
                    </div>
                    <div class="risk-health-metric">
                        <div class="risk-health-value" id="risk-total-files">—</div>
                        <div class="risk-health-label">Total files</div>
                    </div>
                    <div class="risk-health-metric">
                        <div class="risk-health-value" id="risk-avg-risk">—</div>
                        <div class="risk-health-label">Average risk / 100</div>
                    </div>
                </div>
                <div class="risk-highlights">
                    <div class="risk-highlight">
                        <span class="risk-highlight-label">🔥 Most risky</span>
                        <span id="risk-most-risky" class="risk-highlight-value">—</span>
                    </div>
                    <div class="risk-highlight">
                        <span class="risk-highlight-label">🔗 Most connected</span>
                        <span id="risk-most-connected" class="risk-highlight-value">—</span>
                    </div>
                </div>
            </div>

            <div class="risk-section" id="risk-distribution">
                <h3>Risk Distribution</h3>
                <div class="risk-bar">
                    <div class="risk-bar-high" id="risk-bar-high"></div>
                    <div class="risk-bar-medium" id="risk-bar-medium"></div>
                    <div class="risk-bar-low" id="risk-bar-low"></div>
                </div>
                <div class="risk-legend">
                    <span class="risk-legend-item"><span class="risk-dot high"></span> High: <span id="risk-high-count">0</span> files (<span id="risk-high-pct">0%</span>)</span>
                    <span class="risk-legend-item"><span class="risk-dot medium"></span> Medium: <span id="risk-medium-count">0</span> files (<span id="risk-medium-pct">0%</span>)</span>
                    <span class="risk-legend-item"><span class="risk-dot low"></span> Low: <span id="risk-low-count">0</span> files (<span id="risk-low-pct">0%</span>)</span>
                </div>
            </div>

            <div class="risk-section" id="risk-trend">
                <h3>📈 Risk Trend <span class="risk-trend-caption">avg complexity over time</span></h3>
                <div id="risk-trend-chart" class="risk-trend-chart"></div>
            </div>

            <div class="risk-section" id="risk-scatter">
                <h3>📊 Churn × Complexity <span class="risk-trend-caption">log scale · click a point to focus</span></h3>
                <div id="risk-scatter-chart" class="risk-scatter-chart"></div>
            </div>

            <div class="risk-section risk-collapsible" id="risk-complexity-trends">
                <button type="button" class="risk-section-header risk-collapsed" id="risk-toggle-complexity-trends">
                    <span class="risk-arrow" aria-hidden="true"></span>
                    <span class="risk-header-label">📈 COMPLEXITY TREND</span>
                    <span class="risk-count-badge" id="risk-complexity-trends-badge">0</span>
                </button>
                <div id="risk-list-complexity-trends" class="risk-files-list risk-collapsed"></div>
            </div>

            <div class="risk-section risk-collapsible" id="risk-symbol-cycles">
                <button type="button" class="risk-section-header risk-collapsed" id="risk-toggle-symbol-cycles">
                    <span class="risk-arrow" aria-hidden="true"></span>
                    <span class="risk-header-label">🔁 SYMBOL CYCLES</span>
                    <span class="risk-count-badge" id="risk-symbol-cycles-badge">0</span>
                </button>
                <div id="risk-list-symbol-cycles" class="risk-files-list risk-collapsed"></div>
            </div>

            <div class="risk-section risk-collapsible" id="risk-rising">
                <button type="button" class="risk-section-header risk-collapsed" id="risk-toggle-rising">
                    <span class="risk-arrow" aria-hidden="true"></span>
                    <span class="risk-header-label">🔥 RECENTLY HOT</span>
                    <span class="risk-count-badge" id="risk-rising-badge">0</span>
                </button>
                <div id="risk-list-rising" class="risk-files-list risk-collapsed"></div>
            </div>

            <div class="risk-section risk-collapsible" id="risk-bus">
                <button type="button" class="risk-section-header risk-collapsed" id="risk-toggle-bus">
                    <span class="risk-arrow" aria-hidden="true"></span>
                    <span class="risk-header-label">👤 BUS FACTOR RISK</span>
                    <span class="risk-count-badge" id="risk-bus-badge">0</span>
                </button>
                <div id="risk-list-bus" class="risk-files-list risk-collapsed"></div>
            </div>

            <div class="risk-section risk-collapsible" id="risk-section-high">
                <button type="button" class="risk-section-header risk-collapsed" id="risk-toggle-high">
                    <span class="risk-arrow" aria-hidden="true"></span>
                    <span class="risk-header-label">🔴 HIGH RISK FILES</span>
                    <span class="risk-count-badge" id="risk-high-badge">0</span>
                </button>
                <div class="risk-files-list risk-collapsed" id="risk-list-high"></div>
            </div>

            <div class="risk-section risk-collapsible" id="risk-section-medium">
                <button type="button" class="risk-section-header risk-collapsed" id="risk-toggle-medium">
                    <span class="risk-arrow" aria-hidden="true"></span>
                    <span class="risk-header-label">🟡 MEDIUM RISK FILES</span>
                    <span class="risk-count-badge" id="risk-medium-badge">0</span>
                </button>
                <div class="risk-files-list risk-collapsed" id="risk-list-medium"></div>
            </div>

            <div class="risk-section risk-collapsible" id="risk-section-low">
                <button type="button" class="risk-section-header risk-collapsed" id="risk-toggle-low">
                    <span class="risk-arrow" aria-hidden="true"></span>
                    <span class="risk-header-label">🟢 LOW RISK FILES</span>
                    <span class="risk-count-badge" id="risk-low-badge">0</span>
                </button>
                <div class="risk-files-list risk-collapsed" id="risk-list-low"></div>
            </div>
        </div>
    </div>

    <!-- Architecture Rules View (V2-20) -->
    <div id="arch-view" class="tab-content" data-tab="arch">
        <div class="view-toolbar arch-toolbar">
            <h2>🏛️ Architecture Rules</h2>
            <div class="arch-toolbar-actions">
                <button id="arch-edit-rules" type="button" class="view-action" title="Create or open .aura/arch-rules.json">⚙️ Edit rules</button>
                <button id="arch-baseline" type="button" class="view-action" title="Freeze current violations so only new ones alert">📌 Baseline violations</button>
                <button id="arch-reset-baseline" type="button" class="view-action" title="Clear the baseline: every violation alerts again">↺ Reset baseline</button>
                <button id="arch-export" type="button" class="view-action" title="Export a Markdown report">📤 Export</button>
            </div>
        </div>
        <div id="arch-content"></div>
    </div>

    <!-- Treemap View -->
    <div id="treemap-view" class="tab-content" data-tab="treemap">
        <div class="view-toolbar treemap-toolbar">
            <div id="treemap-breadcrumb"><span class="treemap-crumb treemap-crumb-root" data-path="">root</span></div>
            <div class="treemap-controls">
                <label>Size: <select id="treemap-size-metric" class="view-select">
                    <option value="linesOfCode" selected>LOC</option>
                    <option value="complexity">Complexity</option>
                    <option value="size">File size</option>
                </select></label>
                <label>Color: <select id="treemap-color-metric" class="view-select">
                    <option value="complexity" selected>Complexity</option>
                    <option value="fanIn">Fan-in</option>
                    <option value="fanOut">Fan-out</option>
                    <option value="language">Language</option>
                </select></label>
                <button id="treemap-city" type="button" class="view-action" title="Open the 2.5D City view">🏙️ See as city</button>
            </div>
                <div class="view-bar-actions">
                    <button type="button" class="view-action query-open" data-query-tab="treemap" title="Query palette (Ctrl+K) — this view lists what the query matches">🔍 Query</button>
                    <button type="button" class="view-action" data-export-tab="treemap" title="Export the cells as CSV">📤 Export</button>
                </div>
        </div>
        <div id="treemap-container"></div>
    </div>

    <!-- Chord Diagram View -->
    <div id="chord-view" class="tab-content" data-tab="chord">
        <div class="view-toolbar chord-toolbar">
            <div class="chord-controls">
                <label>Group by: <select id="chord-group-by" class="view-select">
                    <option value="directory" selected>Directory</option>
                    <option value="language">Language</option>
                    <option value="layer">Architecture layer</option>
                    <option value="community">Community</option>
                </select></label>
                <label title="Hide the ribbons thinner than this — long tails drown the signal">Min flow: <select id="chord-min-flow" class="view-select">
                    <option value="1" selected>≥ 1</option>
                    <option value="2">≥ 2</option>
                    <option value="4">≥ 4</option>
                    <option value="8">≥ 8</option>
                </select></label>
            </div>
                <div class="view-bar-actions">
                    <button type="button" class="view-action query-open" data-query-tab="chord" title="Query palette (Ctrl+K) — this view lists what the query matches">🔍 Query</button>
                    <button type="button" class="view-action" data-export-tab="chord" title="Export the diagram as SVG or the flows as CSV">📤 Export</button>
                </div>
        </div>
        <!-- The stage owns the panel and the circle: the panel anchors below the
             toolbar (anchoring it to the tab itself put it over the Group by
             bar) and the container keeps wiping its own children on every
             render. -->
        <div id="chord-stage">
            <!-- Same window family as the 3D graph's palettes: the
                 float-window chrome (sidebar background, hairline, radius,
                 shadow, blur), a header that drags it, and no close button —
                 the panel is the only way to read the groups. -->
            <div id="chord-panel" class="float-window chord-panel">
                <div class="chord-panel-head float-window-header">
                    <button type="button" id="chord-panel-back" class="chord-panel-btn hidden" title="Back to the group list">← groups</button>
                    <span class="chord-panel-title" id="chord-panel-title">🏷 Groups</span>
                    <button type="button" id="chord-panel-up" class="chord-panel-btn hidden" title="Group one directory higher">↩</button>
                </div>
                <div id="chord-panel-body" class="chord-panel-body"></div>
            </div>
            <div id="chord-container"></div>
        </div>
    </div>

    <!-- Timeline Chart View -->
    <div id="timeline-view" class="tab-content" data-tab="timeline">
        <!-- Shallow-clone warning (V3-14) — history-derived metrics are partial -->
        <div id="shallow-bar" class="hidden">
            <span class="shallow-icon">⚠️</span>
            <span id="shallow-text" class="shallow-text"></span>
            <code id="shallow-command" class="shallow-command">git fetch --unshallow</code>
            <button id="shallow-copy" class="shallow-btn" title="Copy the fix command">Copy</button>
            <button id="shallow-close" class="shallow-btn" title="Hide for this session">✕</button>
        </div>
        <div class="view-toolbar tchart-toolbar">
            <div class="tchart-controls">
                <label>Metric: <select id="tchart-metric" class="view-select">
                    <option value="loc" selected>Lines of Code</option>
                    <option value="files">File Count</option>
                    <option value="complexity">Avg Complexity</option>
                    <option value="totalComplexity">Total Complexity</option>
                </select></label>
                <span class="tchart-stats" id="tchart-stats"></span>
            </div>
                <div class="view-bar-actions">
                    <button type="button" class="view-action" data-export-tab="timeline" title="Export the series as CSV">📤 Export</button>
                </div>
        </div>
        <div id="tchart-container"></div>
    </div>

    <!-- DSM View -->
    <div id="dsm-view" class="tab-content" data-tab="dsm">
        <div class="view-toolbar dsm-toolbar">
            <div class="dsm-controls">
                <label>Group by: <select id="dsm-group-by" class="view-select">
                    <option value="directory" selected>Directory</option>
                    <option value="language">Language</option>
                    <option value="layer">Architecture layer</option>
                    <option value="community">Community</option>
                </select></label>
                <label>Sort: <select id="dsm-sort" class="view-select">
                    <option value="group" selected>Group</option>
                    <option value="name">Name</option>
                    <option value="fanIn">Fan-in</option>
                    <option value="fanOut">Fan-out</option>
                </select></label>
            </div>
                <div class="view-bar-actions">
                    <button type="button" class="view-action query-open" data-query-tab="dsm" title="Query palette (Ctrl+K) — this view lists what the query matches">🔍 Query</button>
                    <button type="button" class="view-action" data-export-tab="dsm" title="Export the dependency list as Markdown">📤 Export</button>
                </div>
        </div>
        <div id="dsm-container"></div>
    </div>

    <!-- Coupling View -->
    <div id="coupling-view" class="tab-content" data-tab="coupling">
        <div class="view-toolbar coupling-toolbar">
            <div class="coupling-title">🔗 Temporal Co-change</div>
            <div class="coupling-actions">
                <label class="coupling-label">Window
                    <select id="coupling-window" class="view-select">
                        <option value="90">90 days</option>
                        <option value="365" selected>365 days</option>
                        <option value="730">2 years</option>
                    </select>
                </label>
                <label class="coupling-label">Min score
                    <select id="coupling-min" class="view-select">
                        <option value="0.2" selected>0.2</option>
                        <option value="0.4">0.4</option>
                        <option value="0.6">0.6</option>
                    </select>
                </label>
                <button id="coupling-show-graph" class="view-action" title="Show the top pairs as virtual links in the 3D graph">Show on graph</button>
            </div>
            <div class="view-bar-actions">
                    <button type="button" class="view-action query-open" data-query-tab="coupling" title="Query palette (Ctrl+K) — this view lists what the query matches">🔍 Query</button>
                <button type="button" class="view-action" data-export-tab="coupling" title="Export the pairs as CSV">📤 Export</button>
            </div>
        </div>
        <p id="coupling-summary" class="coupling-summary"></p>
        <div class="table-scroll">
            <table class="aura-table">
                <thead>
                    <tr>
                        <th data-col="pair">Pair</th>
                        <th data-col="cochanges" class="num">Co-changes</th>
                        <th data-col="jaccard" class="num">Jaccard</th>
                        <th data-col="support" class="num">Support</th>
                        <th data-col="aCommits" class="num">A</th>
                        <th data-col="bCommits" class="num">B</th>
                    </tr>
                </thead>
                <tbody id="coupling-body"></tbody>
            </table>
        </div>
    </div>

    <!-- Table View -->
    <div id="table-view" class="tab-content" data-tab="table">        <div class="view-toolbar table-toolbar">
            <span class="search-icon">⌕</span>
            <input type="text" id="table-search" placeholder="Filter files..." autocomplete="off">
                <div class="view-bar-actions">
                    <button type="button" id="table-query" class="view-action query-open" data-query-tab="table" title="Query palette (Ctrl+K) — this view lists what the query matches">🔍 Query</button>
                    <button type="button" class="view-action" data-export-tab="table" title="Export the rows on screen as CSV">📤 Export</button>
                </div>
        </div>
        <div class="table-scroll">
            <table class="aura-table">
                <thead>
                    <tr>
                        <th data-col="name">File</th>
                        <th data-col="language">Lang</th>
                        <th data-col="layer">Layer</th>
                        <th data-col="loc" class="num">LOC</th>
                        <th data-col="complexity" class="num">Complexity</th>
                        <th data-col="cognitive" class="num" title="Highest Sonar cognitive complexity among this file's functions">Cog. max</th>
                        <th data-col="fanIn" class="num">Fan-in</th>
                        <th data-col="fanOut" class="num">Fan-out</th>
                        <th data-col="symbols" class="num">Symbols</th>
                        <th data-col="group">Folder</th>
                        <th data-col="trend" class="num" title="Complexity slope per 30 days from git history">Trend</th>
                    </tr>
                </thead>
                <tbody id="table-body"></tbody>
            </table>
        </div>
    </div>

    <!-- Timeline Bar (Time Travel) -->
    <div id="timeline-bar" class="hidden">
        <div id="timeline-from-controls" class="hidden">
            <button id="timeline-from-prev" class="timeline-btn from-btn" title="From: previous commit">◀</button>
            <button id="timeline-from-next" class="timeline-btn from-btn" title="From: next commit">▶</button>
        </div>
        <div id="timeline-slider-wrap">
            <input type="range" id="timeline-from-slider" class="hidden" min="0" max="0" value="0" step="1">
            <input type="range" id="timeline-slider" min="0" max="0" value="0" step="1">
        </div>
        <div id="timeline-info">
            <span id="timeline-hash">—</span>
            <span id="timeline-message">—</span>
            <span id="timeline-date">—</span>
        </div>
        <div id="timeline-progress" class="hidden">
            <span id="timeline-progress-text">⏳ 0/0</span>
        </div>
        <div id="timeline-right-controls">
            <button id="timeline-prev" class="timeline-btn" title="Previous commit (←)">◀</button>
            <button id="timeline-next" class="timeline-btn" title="Next commit (→)">▶</button>
            <button id="timeline-impact" class="timeline-btn impact-btn" title="Show impact cascade (I)">💥</button>
            <button id="timeline-compare" class="timeline-btn compare-btn" title="Compare two commits (V)">⇄</button>
        </div>
    </div>

    <!-- Bottom Filter Bar -->
    <footer id="filter-bar">
        <div class="filter-group graph-only" id="language-filters">
            <button class="filter-btn active" data-lang="c-source" data-color="#4fc3f7">
                <span class="filter-dot" style="background:#4fc3f7"></span> .c
            </button>
            <button class="filter-btn active" data-lang="c-header" data-color="#81d4fa">
                <span class="filter-dot" style="background:#81d4fa"></span> .h
            </button>
            <button class="filter-btn active" data-lang="cpp-source" data-color="#0288d1">
                <span class="filter-dot" style="background:#0288d1"></span> .cpp
            </button>
            <button class="filter-btn active" data-lang="cpp-header" data-color="#4fc3f7">
                <span class="filter-dot" style="background:#4fc3f7"></span> .hpp
            </button>
            <button class="filter-btn active" data-lang="javascript" data-color="#ffd54f">
                <span class="filter-dot" style="background:#ffd54f"></span> JS
            </button>
            <button class="filter-btn active" data-lang="typescript" data-color="#64b5f6">
                <span class="filter-dot" style="background:#64b5f6"></span> TS
            </button>
            <button class="filter-btn active" data-lang="python" data-color="#81c784">
                <span class="filter-dot" style="background:#81c784"></span> PY
            </button>
            <button class="filter-btn active" data-lang="css" data-color="#ce93d8">
                <span class="filter-dot" style="background:#ce93d8"></span> CSS
            </button>
            <button class="filter-btn active" data-lang="html" data-color="#ff8a65">
                <span class="filter-dot" style="background:#ff8a65"></span> HTML
            </button>
            <button class="filter-btn active" data-lang="java" data-color="#e57373">
                <span class="filter-dot" style="background:#e57373"></span> Java
            </button>
            <button class="filter-btn active" data-lang="go" data-color="#4dd0e1">
                <span class="filter-dot" style="background:#4dd0e1"></span> Go
            </button>
            <button class="filter-btn active" data-lang="rust" data-color="#ffb74d">
                <span class="filter-dot" style="background:#ffb74d"></span> Rust
            </button>
            <button class="filter-btn active" data-lang="csharp" data-color="#9c6ade">
                <span class="filter-dot" style="background:#9c6ade"></span> C#
            </button>
            <button class="filter-btn active" data-lang="php" data-color="#8892bf">
                <span class="filter-dot" style="background:#8892bf"></span> PHP
            </button>
            <button class="filter-btn active" data-lang="vue" data-color="#42b883">
                <span class="filter-dot" style="background:#42b883"></span> Vue
            </button>
            <button class="filter-btn active" data-lang="bash" data-color="#89e051">
                <span class="filter-dot" style="background:#89e051"></span> SH
            </button>
            <button class="filter-btn active" data-lang="lua" data-color="#536dfe">
                <span class="filter-dot" style="background:#536dfe"></span> Lua
            </button>
            <button class="filter-btn" data-lang="documentation" data-color="#b0bec5" style="display:none">
                <span class="filter-dot" style="background:#b0bec5"></span> 📄 Docs
            </button>
        </div>
        <div class="filter-separator graph-only"></div>
        <div class="filter-group graph-only">
            <button class="filter-btn" id="btn-dag-mode" title="Hierarchical mode">⊞ DAG</button>
            <button class="filter-btn" id="btn-highlight-orphans" title="Orphan nodes">◎ Orphans</button>
            <button class="filter-btn" id="btn-dead-code" title="Dead code detection">☠️ Dead</button>
            <button class="filter-btn" id="btn-cycles" title="Circular dependencies">🔄 Cycles</button>
            <button class="filter-btn" id="btn-dirty-only" title="Only files with uncommitted changes (git working tree)">✏️ Dirty</button>
            <button class="filter-btn active" id="btn-notes" title="Show note indicators on annotated files">📝 Notes<span id="notes-stale-count" class="filter-count" style="display:none">0</span></button>
            <button class="filter-btn" id="btn-centrality-halos" title="Glow + tilted orbit with a moon around the top 10% most central files (PageRank)">💠 Centrality</button>
            <button class="filter-btn" id="btn-stale-notes" title="No stale notes" disabled>⚠️ Stale</button>
            <button class="filter-btn" id="btn-cochange-links" title="Show virtual temporal-coupling links (co-change without a direct dependency)">🔗 Co-change</button>
            <button class="filter-btn" id="btn-group-dirs" title="Group by directory">📁 Groups</button>
            <button class="filter-btn" id="btn-path-mode" title="Find path between 2 nodes">🔗 Path</button>
            <button class="filter-btn" id="btn-labels" title="Show file names">🏷️ Names</button>
            <button class="filter-btn" id="btn-recenter" title="Recenter view">🎯 Center</button>
            <button class="filter-btn" id="btn-pilot" title="Pilot mode — free flight (WASD, mouse look, Esc to exit)">🚀 Pilot</button>
        </div>
        <div class="filter-separator graph-only"></div>
        <div class="filter-group graph-only">
            <select id="heatmap-select" class="filter-select" title="Coloring mode">
                <option value="off">🎨 By language</option>
                <option value="complexity">🔥 Complexity</option>
                <option value="cognitive">🧠 Cognitive</option>
                <option value="fanIn">📥 Fan-in</option>
                <option value="fanOut">📤 Fan-out</option>
                <option value="loc">📏 Lines of code</option>
                <option value="churn">⏱ Churn (commits)</option>
                <option value="cochange">🔗 Co-change</option>
                <option value="lastModified">📆 Last update</option>
                <option value="layers">🏛️ Architecture layers</option>
                <option value="community">🧩 Communities</option>
            </select>
        </div>
        <div class="filter-separator graph-only"></div>
        <div class="filter-group graph-only">
            <label class="filter-label" title="Hide edges whose resolution confidence is below this threshold">
                Edge confidence
                <select id="confidence-filter" class="filter-select">
                    <option value="0">All edges</option>
                    <option value="0.5">≥ 0.5</option>
                    <option value="0.6">≥ 0.6</option>
                    <option value="0.8">≥ 0.8</option>
                    <option value="0.9">≥ 0.9</option>
                    <option value="1">Exact only</option>
                </select>
            </label>
        </div>
        <div class="filter-separator graph-only"></div>
        <div class="filter-group graph-only">
            <label class="filter-label">
                Node size
                <input type="range" id="node-size-slider" min="1" max="10" value="4" step="0.5">
            </label>
        </div>
        <div class="filter-separator graph-only"></div>
        <div class="filter-group graph-only">
            <label class="filter-label">
                Spread
                <input type="range" id="spread-slider" min="1" max="5" value="1" step="0.5">
            </label>
        </div>
        <div class="filter-separator graph-only"></div>
        <div class="filter-group graph-only">
            <label class="filter-label">
                Depth
                <input type="range" id="depth-slider" min="1" max="5" value="1" step="1">
                <span id="depth-value">1</span>
            </label>
        </div>


    </footer>
    </div><!-- /app-layout -->

    <!-- Heatmap Legend (overlay, outside grid) -->
    <div id="heatmap-legend" class="hidden">
        <span class="legend-label" id="legend-low">Low</span>
        <div class="legend-gradient" id="legend-gradient"></div>
        <span class="legend-label" id="legend-high">High</span>
        <span class="legend-mode" id="legend-mode">—</span>
    </div>

    <!-- Group Palette (overlay) — Communities or Architecture layers -->
    <div id="community-palette" class="float-window hidden">
        <div class="community-palette-header float-window-header">
            <select id="palette-mode" class="palette-mode" title="Palette content — Communities groups the Louvain partition, Layers groups the architecture rules. Documentation is excluded from both.">
                <option value="community">🧩 Communities</option>
                <option value="layers">🏛️ Layers</option>
            </select>
            <div class="community-palette-actions float-window-actions">
                <button id="community-select-all" class="float-window-btn" title="Select all">All</button>
                <button id="community-select-none" class="float-window-btn" title="Unselect all">None</button>
                <button id="community-palette-close" class="float-window-btn" title="Close">✕</button>
            </div>
        </div>
        <div id="community-list"></div>
    </div>

    <!-- Warps Panel (overlay) -->
    <div id="warps-panel" class="float-window hidden">
        <div class="warps-panel-header float-window-header">
            <span class="float-window-title">🌀 Warps</span>
            <div class="warps-panel-actions float-window-actions">
                <button id="warps-capture" class="float-window-btn" title="Capture the current view">📌</button>
                <button id="warps-panel-close" class="float-window-btn" title="Close">✕</button>
            </div>
        </div>
        <div id="warps-list"></div>
    </div>

    <!-- Warp Modal (name + quick slot) -->
    <div id="warp-modal" class="hidden">
        <div class="warp-modal-header">
            <span id="warp-modal-title">📌 New Warp</span>
            <button id="warp-modal-close" title="Close">✕</button>
        </div>
        <div class="warp-modal-body">
            <label class="warp-field">
                <span>Name</span>
                <input id="warp-name-input" type="text" maxlength="60" placeholder="Warp name…" />
            </label>
            <label class="warp-field">
                <span>Quick slot</span>
                <select id="warp-slot-select">
                    <option value="">—</option>
                    <option value="1">Alt+Shift+1</option>
                    <option value="2">Alt+Shift+2</option>
                    <option value="3">Alt+Shift+3</option>
                    <option value="4">Alt+Shift+4</option>
                    <option value="5">Alt+Shift+5</option>
                    <option value="6">Alt+Shift+6</option>
                    <option value="7">Alt+Shift+7</option>
                    <option value="8">Alt+Shift+8</option>
                    <option value="9">Alt+Shift+9</option>
                </select>
            </label>
            <p class="warp-hint">The current camera pose (position + view target) is captured — fly back with a click, or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>1–9</kbd> in orbit mode.</p>
        </div>
        <div class="warp-modal-footer">
            <button id="warp-save" class="qm-btn qm-primary">Save</button>
            <button id="warp-cancel" class="qm-btn">Cancel</button>
        </div>
    </div>

    <!-- Query autocomplete — deliberately OUTSIDE the palette: .float-window
         carries backdrop-filter, which makes it the containing block of every
         position:fixed child, so an inside list would be clipped by its
         overflow:hidden. JS places it from the input's viewport rectangle. -->
    <div id="qb-suggest" class="qb-suggest hidden"></div>

    <!-- Query palette (overlay) — same floating family as Warps and the maps -->
    <div id="query-palette" class="float-window hidden">
        <div class="float-window-header">
            <span class="float-window-title">🔍 Query</span>
            <div class="float-window-actions">
                <button id="query-palette-reset" class="float-window-btn" title="Back to the centre">⟲</button>
                <button id="query-palette-close" class="float-window-btn" title="Close (Esc)">✕</button>
            </div>
        </div>
        <div class="query-palette-body">
            <div class="qb-input-wrap">
                <input type="text" id="qb-name" class="query-input" maxlength="60"
                    placeholder="Name (optional)" spellcheck="false" autocomplete="off"
                    title="Name given to ⭐ Save — Enter jumps to the expression" />
            </div>
            <div class="qb-input-wrap query-expr-wrap">
                <input type="text" id="qb-input" class="query-input query-expr"
                    placeholder='complexity > 20 AND fanIn > 5'
                    spellcheck="false" autocomplete="off" />
                <button type="button" id="qb-suggest-toggle" class="query-suggest-toggle"
                    title="Show the field list (Ctrl+Space)" aria-label="Show the field list"
                    aria-expanded="false">▾</button>
            </div>
            <div id="qb-error" class="query-error hidden"></div>
            <div id="qb-modes" class="query-modes" role="group" aria-label="How matches are applied">
                <button type="button" class="view-action active" data-mode="highlight" title="Dim what does not match — applied as you type">Highlight</button>
                <button type="button" class="view-action" data-mode="filter" title="Hide what does not match">Filter</button>
                <button type="button" class="view-action" data-mode="select" title="Multi-select what matches">Select</button>
            </div>
            <div id="qb-status" class="query-summary">—</div>
            <div id="qb-agg" class="query-aggregates"></div>
            <div class="query-actions">
                <button id="qb-clear" type="button" class="view-action" title="Clear the query (Esc)">✕ Clear</button>
                <button id="qb-save" type="button" class="view-action" title="Save this query">⭐ Save</button>
                <button id="qb-open-list" type="button" class="view-action" title="Saved queries">📚 Saved <span id="qb-saved-count"></span></button>
            </div>
            <div id="query-saved" class="query-saved hidden">
                <div id="queries-modal-list"></div>
            </div>
        </div>
    </div>

    <!-- Tooltip (overlay, outside grid) -->
    <div id="tooltip" class="hidden">
        <div class="tooltip-name" id="tooltip-name">—</div>
        <div class="tooltip-meta" id="tooltip-meta">—</div>
    </div>

    <!-- Minimap (overlay) -->
    <div id="minimap" class="float-window hidden">
        <div class="minimap-header float-window-header">
            <span class="float-window-title">🗺️ Minimap</span>
            <div class="float-window-actions">
                <button id="minimap-close" class="float-window-btn" title="Close">✕</button>
            </div>
        </div>
        <canvas id="minimap-canvas" width="200" height="200"></canvas>
    </div>

    <!-- Pilot HUD (overlay) -->
    <div id="pilot-hud" class="hidden">
        <span class="pilot-title">🚀 PILOT</span>
        <span class="pilot-speed">speed <span id="pilot-speed-mult">×1</span></span>
        <span id="pilot-pad" class="pilot-pad hidden"></span>
        <span class="pilot-keys"><kbd>W A S D</kbd> move · <kbd>Q</kbd>/<kbd>E</kbd> down/up · hold <kbd>LMB</kbd>/<kbd>RMB</kbd> fwd/back · wheel = speed · <kbd>Shift</kbd> boost · <kbd>Esc</kbd>/<kbd>Space</kbd> exit · 🎮 sticks = move/look, <kbd>L2</kbd> down, <kbd>R2</kbd> boost, <kbd>✕</kbd> reset, <kbd>○</kbd> exit</span>
    </div>

    <!-- Flowchart Modal (overlay) -->
    <div id="flow-modal" class="hidden">
        <div class="flow-modal-header">
            <span id="flow-crumbs">⑂ Flow</span>
            <div class="flow-modal-actions">
                <span id="flow-badge" class="flow-badge">—</span>
                <button id="flow-export" title="Export as SVG">⤓ SVG</button>
                <button id="flow-modal-close" title="Close">✕</button>
            </div>
        </div>
        <div id="flow-body"></div>
    </div>

    <!-- Settings Modal (overlay) -->
    <div id="settings-modal" class="hidden">
        <div class="help-modal-content">
            <div class="help-modal-header">
                <span>⚙️ Aura Settings</span>
                <button id="settings-modal-close" title="Close">✕</button>
            </div>
            <div class="help-modal-body">
                <section class="settings-group">
                    <h4 class="settings-group-title">🎨 Graph &amp; links</h4>
                    <div class="settings-row">
                        <label for="set-linkStyle">Link style<span class="settings-hint">Straight or curved dependency edges</span></label>
                        <select id="set-linkStyle" data-setting="linkStyle">
                            <option value="straight">Straight</option>
                            <option value="curved">Curved</option>
                        </select>
                    </div>
                    <div class="settings-row">
                        <label for="set-linkCurvature">Link curvature<span class="settings-hint">0 = straight, 1 = highly curved (when style is curved)</span></label>
                        <input id="set-linkCurvature" data-setting="linkCurvature" type="number" min="0" max="1" step="0.05" />
                    </div>
                    <div class="settings-row">
                        <label for="set-selectedNodeEffect">Selected node effect<span class="settings-hint">Soft halo (Glow) or real bloom post-processing</span></label>
                        <select id="set-selectedNodeEffect" data-setting="selectedNodeEffect">
                            <option value="glow">Glow</option>
                            <option value="bloom">Bloom</option>
                        </select>
                    </div>
                    <div class="settings-row" data-visible-when="selectedNodeEffect=bloom">
                        <label for="set-bloomStrength">Bloom intensity<span class="settings-hint">Used when the effect is Bloom</span></label>
                        <input id="set-bloomStrength" data-setting="bloomStrength" type="number" min="0" max="5" step="0.1" />
                    </div>
                    <div class="settings-row" data-visible-when="selectedNodeEffect=bloom">
                        <label for="set-bloomRadius">Bloom radius</label>
                        <input id="set-bloomRadius" data-setting="bloomRadius" type="number" min="0" max="2" step="0.1" />
                    </div>
                    <div class="settings-row" data-visible-when="selectedNodeEffect=bloom">
                        <label for="set-bloomThreshold">Bloom threshold</label>
                        <input id="set-bloomThreshold" data-setting="bloomThreshold" type="number" min="0" max="1" step="0.05" />
                    </div>
                </section>
                <section class="settings-group">
                    <h4 class="settings-group-title">🎥 Camera &amp; selection</h4>
                    <div class="settings-row">
                        <label for="set-rotateSpeed">Mouse rotation speed<span class="settings-hint">Speed when dragging the 3D graph (1 = default)</span></label>
                        <span class="settings-slider-wrap">
                            <input type="range" id="set-rotateSpeed" data-setting="rotateSpeed" min="1" max="5" step="0.1" value="1">
                            <span id="set-rotateSpeed-value">1.0</span>
                        </span>
                    </div>
                    <div class="settings-row">
                        <label for="set-focusDistance">Focus distance<span class="settings-hint">How close the camera stops on a click, search jump or follow editor (scene units)</span></label>
                        <span class="settings-slider-wrap">
                            <input type="range" id="set-focusDistance" data-setting="focusDistance" min="40" max="400" step="10" value="120">
                            <span id="set-focusDistance-value">120</span>
                        </span>
                    </div>
                    <div class="settings-row">
                        <label for="set-followEditor">Follow editor<span class="settings-hint">Fly to the active file; manual camera movement pauses it (👁)</span></label>
                        <input id="set-followEditor" data-setting="followEditor" type="checkbox" />
                    </div>
                    <div class="settings-row">
                        <label for="set-breadcrumbs">Navigation trail<span class="settings-hint">Record every visited place over the graph — click a chip or press Backspace to go back</span></label>
                        <input id="set-breadcrumbs" data-setting="breadcrumbs" type="checkbox" />
                    </div>
                    <div class="settings-row">
                        <label for="set-edgeClickSelect">Select both nodes on edge click<span class="settings-hint">Clicking an edge always frames both files and glows the edge pink; this also multi-selects them</span></label>
                        <input id="set-edgeClickSelect" data-setting="edgeClickSelect" type="checkbox" />
                    </div>
                </section>
                <section class="settings-group">
                    <h4 class="settings-group-title">🚀 Pilot &amp; gamepad</h4>
                    <div class="settings-row">
                        <label for="set-flightSpeed">Flight speed<span class="settings-hint">Pilot mode base speed (×, scene-scaled)</span></label>
                        <input id="set-flightSpeed" data-setting="flightSpeed" type="number" min="0.25" max="4" step="0.05" />
                    </div>
                    <div class="settings-row">
                        <label for="set-flightSmoothing">Flight smoothing<span class="settings-hint">Acceleration / damping time constant (s) — low = snappy</span></label>
                        <input id="set-flightSmoothing" data-setting="flightSmoothing" type="number" min="0.02" max="0.5" step="0.01" />
                    </div>
                    <div class="settings-row">
                        <label for="set-mouseSensitivity">Mouse look sensitivity<span class="settings-hint">Radians per pixel while flying</span></label>
                        <input id="set-mouseSensitivity" data-setting="mouseSensitivity" type="number" min="0.0005" max="0.01" step="0.0005" />
                    </div>
                    <div class="settings-row">
                        <label for="set-invertY">Invert mouse Y (flight)<span class="settings-hint">Flight look: moving up looks down</span></label>
                        <input id="set-invertY" data-setting="invertY" type="checkbox" />
                    </div>
                    <div class="settings-row">
                        <label for="set-gamepadEnabled">Gamepad in pilot mode<span class="settings-hint">Left stick moves, right stick looks, L2/R2 descend/boost (DualSense, Xbox…)</span></label>
                        <input id="set-gamepadEnabled" data-setting="gamepadEnabled" type="checkbox" />
                    </div>
                </section>
                <section class="settings-group">
                    <h4 class="settings-group-title">🛡️ Risk &amp; analysis</h4>
                    <div class="settings-row">
                        <label for="set-riskWindow">Risk history window<span class="settings-hint">Git history used for churn, scoring and explanations</span></label>
                        <select id="set-riskWindow" data-setting="riskWindow">
                            <option value="30">30 days</option>
                            <option value="90">90 days</option>
                            <option value="365">365 days</option>
                        </select>
                    </div>
                    <div class="settings-row">
                        <label for="set-complexityTrendThreshold">Complexity trend threshold<span class="settings-hint">Complexity points per 30 days that flag a file as degrading</span></label>
                        <input id="set-complexityTrendThreshold" data-setting="complexityTrendThreshold" type="number" min="0" max="20" step="0.1" />
                    </div>
                    <div class="settings-row">
                        <label for="set-riskCentrality">Use PageRank centrality<span class="settings-hint">Replace fan-in with PageRank in the risk score</span></label>
                        <input id="set-riskCentrality" data-setting="riskCentrality" type="checkbox" />
                    </div>
                    <div class="settings-row">
                        <label for="set-autoRefresh">Auto-refresh on save<span class="settings-hint">Re-analyze changed files automatically</span></label>
                        <input id="set-autoRefresh" data-setting="autoRefresh" type="checkbox" />
                    </div>
                </section>
                <section class="settings-group">
                    <h4 class="settings-group-title">💡 Editors &amp; hints</h4>
                    <div class="settings-row">
                        <label>Dead code exemptions<span class="settings-hint">Framework/test rules always visible in the detail panel — defaults stay active</span></label>
                        <button id="dead-code-rules-open" class="settings-action-btn" type="button">Edit rules…</button>
                    </div>
                    <div class="settings-row">
                        <label>Architecture rules<span class="settings-hint">Layers, deny rules and baseline — stored in <code>.aura/arch-rules.json</code></span></label>
                        <button id="arch-rules-open" class="settings-action-btn" type="button">Edit rules…</button>
                    </div>
                    <div class="settings-row">
                        <label for="set-codeLens">Symbol CodeLens<span class="settings-hint">⟡ focus · flow · impact above the functions and classes of analyzed files</span></label>
                        <input id="set-codeLens" data-setting="codeLens" type="checkbox" />
                    </div>
                    <div class="settings-row">
                        <label for="set-hover">Import hover<span class="settings-hint">Metrics card on import specifiers (size, complexity, fan-in/out, layer, risk) with actions</span></label>
                        <input id="set-hover" data-setting="hover" type="checkbox" />
                    </div>
                </section>
                <section class="settings-group">
                    <h4 class="settings-group-title">📤 Graph export</h4>
                    <div class="settings-row">
                        <label for="set-mermaidNodeLimit">Mermaid node limit<span class="settings-hint">0 = no limit. Past a few hundred boxes Mermaid draws nothing.</span></label>
                        <input id="set-mermaidNodeLimit" data-setting="mermaidNodeLimit" type="number" min="0" max="5000" step="10" />
                    </div>
                    <div class="settings-row">
                        <label for="set-mermaidEdgeLimit">Mermaid relation limit<span class="settings-hint">0 = no limit. Mermaid refuses more than 500 edges.</span></label>
                        <input id="set-mermaidEdgeLimit" data-setting="mermaidEdgeLimit" type="number" min="0" max="20000" step="50" />
                    </div>
                    <div class="settings-row">
                        <label for="set-graphClusters">Folder clusters<span class="settings-hint">Subgraphs in DOT and Mermaid</span></label>
                        <select id="set-graphClusters" data-setting="graphClusters">
                            <option value="first-level">Top-level folders</option>
                            <option value="full">Every folder</option>
                        </select>
                    </div>
                    <div class="settings-row">
                        <label for="set-graphmlGroups">GraphML folders<span class="settings-hint">A group attribute (Gephi, NetworkX) or nested graphs</span></label>
                        <select id="set-graphmlGroups" data-setting="graphmlGroups">
                            <option value="attribute">Group attribute</option>
                            <option value="nested">Nested graphs</option>
                        </select>
                    </div>
                </section>
                <div class="settings-footer">
                    <span id="settings-open-vscode">Open VS Code Settings →</span>
                    <span class="settings-hint">All settings: Extensions → Aura Visualizer</span>
                </div>
            </div>
        </div>
    </div>

    <!-- Dead-code exemption rules editor -->
    <div id="dead-code-rules-modal" class="hidden">
        <div class="help-modal-content dead-code-rules-content dc-editor-content">
            <div class="help-modal-header">
                <span>🛡️ Dead-code exemptions</span>
                <button id="dead-code-rules-close" title="Close">✕</button>
            </div>
            <div class="help-modal-body dc-editor-body">
                <p class="dc-editor-intro">Built-in defaults (entry points, React/Vue/SwiftUI/servlet/Unity/Arduino, tests) are always active. Custom rules are evaluated after the defaults and stay visible with their reason in the detail panel — they are never silently hidden.</p>
                <div id="dead-code-rules-error" class="dead-code-rules-error"></div>
                <div id="dc-editor-status" class="dc-editor-status"></div>
                <div id="dc-editor-form"></div>
                <details id="dc-editor-raw-wrap" class="dc-editor-raw">
                    <summary>Raw JSON (advanced)</summary>
                    <p class="settings-hint">Valid JSON re-renders the form when you leave the field. The stored file uses <code>{ version, rules }</code>.</p>
                    <textarea id="dead-code-rules-text" spellcheck="false"></textarea>
                </details>
                <details id="dc-editor-defaults" class="dc-editor-defaults">
                    <summary>Built-in defaults (always active)</summary>
                    <div id="dc-editor-defaults-list"></div>
                </details>
                <div class="dead-code-rules-actions dc-editor-actions">
                    <button id="dead-code-rules-reload" type="button">Reload from file</button>
                    <button id="dead-code-rules-example" type="button">Load example</button>
                    <button id="dead-code-rules-open-file" type="button">Open file</button>
                    <button id="dead-code-rules-save" class="primary" type="button" disabled>Save rules</button>
                </div>
            </div>
        </div>
    </div>

    <!-- Architecture rules editor (V2-20) -->
    <div id="arch-rules-modal" class="hidden">
        <div class="help-modal-content dead-code-rules-content arch-editor-content">
            <div class="help-modal-header">
                <span>🏛️ Architecture rules</span>
                <button id="arch-rules-close" title="Close">✕</button>
            </div>
            <div class="help-modal-body arch-editor-body">
                <p class="arch-editor-intro">Layers are matched in order (first match wins). Rules reference layers by name; renaming a layer updates every rule, and the same validation engine as the analysis checks the result before saving. Rule ids are referenced by the baseline — renaming an id makes its baselined violations new again.</p>
                <p class="arch-editor-intro"><strong>＋ Add layer</strong> seeds a ready-to-save layer (<code>layer-1</code> → <code>src/layer-1/**</code>) and selects the name so you can type over it. Deleting a layer also drops the deny rules that started from it (they no longer mean anything) and removes it from every <code>deny</code> list, so the editor never gets stuck on an unsavable state — and when Save is disabled its tooltip says exactly what to fix.</p>
                <div id="arch-rules-error" class="dead-code-rules-error"></div>
                <div id="arch-editor-status" class="arch-editor-status"></div>
                <div id="arch-editor-form"></div>
                <details id="arch-editor-raw-wrap" class="arch-editor-raw">
                    <summary>Raw JSON (advanced)</summary>
                    <p class="settings-hint">Only for fields the form does not expose (<code>edgeTypes</code>, manual ordering). Valid JSON re-renders the form when you leave the field.</p>
                    <textarea id="arch-rules-text" spellcheck="false"></textarea>
                </details>
                <div class="dead-code-rules-actions arch-editor-actions">
                    <button id="arch-rules-reload" type="button">Reload from file</button>
                    <button id="arch-rules-example" type="button">Load example</button>
                    <button id="arch-rules-open-file" type="button">Open file</button>
                    <button id="arch-rules-save" class="primary" type="button" disabled>Save rules</button>
                </div>
            </div>
        </div>
    </div>

    <!-- Resolution report — what the analysis could not see -->
    <div id="resolution-modal" class="hidden">
        <div class="help-modal-content resolution-content">
            <div class="help-modal-header">
                <span>⚠ Resolution</span>
                <button id="resolution-close" title="Close">✕</button>
            </div>
            <div class="help-modal-body">
                <p class="resolution-intro">What Aura read, parsed, resolved and guessed, and why the rest failed. A graph that does not say what it hides is a lie by omission: an empty answer here is not a proof of absence.</p>
                <div id="resolution-body" class="resolution-body"></div>
                <div class="resolution-actions">
                    <span id="resolution-summary" class="resolution-summary"></span>
                    <button id="resolution-export" class="risk-export-btn" type="button">Export report</button>
                </div>
            </div>
        </div>
    </div>

    <!-- Help Modal -->
    <div id="help-modal" class="hidden">
        <div class="help-modal-content">
            <div class="help-modal-header">
                <span>✦ Aura Help — v${version}</span>
                <button id="help-modal-close" title="Close">✕</button>
            </div>
            <div class="help-modal-shell">
                <nav id="help-toc" aria-label="Help contents">
                    <input id="help-search" type="search" placeholder="Search the help…" autocomplete="off" />
                    <div id="help-toc-list"></div>
                    <div id="help-search-count" class="help-toc-count"></div>
                </nav>
                <div class="help-modal-body" id="help-body">

                <h2 class="help-block">What's new</h2>
                <h3>1.6.4</h3>
                <p><strong>🎵 The Chord view, rethought.</strong> <strong>Oriented ribbons</strong> (a gradient from the source colour to the target colour), a <strong>minimum-flow</strong> threshold that drops the one-dependency tail, and a <strong>🏷 Groups</strong> panel that is a floating window of the same family as the 3D graph's palettes — dragged by its header, position remembered, no close button because it <em>is</em> the way to read the groups. <strong>Click a ribbon</strong> to list the concrete file pairs behind it (click focuses one in the 3D graph, right-click opens the shared menu); <strong>↳</strong> or a double-click drills one directory deeper with a <code>↩</code> breadcrumb; <strong>click a row, an arc or a label to isolate a group</strong>, and <strong>Shift+click</strong> adds a second or third one. The <strong>SVG and CSV exports write what the screen shows</strong> — drilled level, min-flow and isolation included, a dimmed ribbon absent from the file rather than merely faded.</p>
                <p><strong>🛡️ The Risk dashboard answers the query.</strong> Its bar carries the same <strong>🔍 Query</strong> button as the other file views: health, distribution, the three lists, the scatter, the bus factor and the exported report all narrow to the matching files. <strong>Percentiles stay computed on the whole repository</strong>, so no score moves because you typed a filter — and an empty match says <code>—</code> instead of a flattering 100 % health.</p>
                <p><strong>🔍 <code>not contains</code> in the query language.</strong> Excluding by pattern no longer needs a regex: <code>name not contains "test"</code>, <code>path not startswith "lib"</code>, <code>path not endswith ".d.ts"</code> — and the SQL-ish <code>does not contain</code> is accepted too. The negations sit next to their positive forms in the palette's operator list.</p>
                <p><strong>🐞 Tooltips stay inside the panel.</strong> Hovering a file near the right edge of the <strong>Treemap</strong>, a cell of the <strong>Matrix</strong>, a ribbon of the <strong>Chord</strong>, a commit of the <strong>Timeline</strong>, or a node of the 3D graph at the border used to push the bubble out of the webview — and the edge is exactly where the newest data sits. One rule now serves every view: flip to the other side of the cursor when that keeps it whole, then clamp on both axes, so the text is always readable where it lands.</p>
                <h3>Previously in 1.6.3</h3>
                <p><strong>⚠️ The resolution report.</strong> Aura now records, per file, what it attempted, what it resolved, <strong>how</strong> it resolved it and <strong>why the rest failed</strong> — six coded reasons (<code>bare-specifier</code> = an external dependency outside the repository, <code>missing-file</code>, <code>outside-root</code>, <code>no-tsconfig</code>, <code>unparsed-file</code>, <code>ambiguous</code>), with <code>./b</code> → <code>b.ts</code> counted as the convention rather than a guess. The <strong>⚠ chip</strong> in the graph bar opens the report: what was read and skipped, what parsed, what resolved per relation type, what was guessed, what failed with a sample per code, and the <strong>blind spots</strong> the analysis cannot see at all. <strong>Aura: Export Resolution Report</strong> writes it as Markdown; the MCP tool <code>get_resolution</code> serves the same document, and <strong>every agent answer</strong> now carries a <code>coverage</code> block warning that an empty result is not a proof of absence. Counters are kept per file, so an incremental save never freezes the report.</p>
                <p><strong>📤 The graph, outside Aura.</strong> <strong>DOT</strong>, <strong>GraphML</strong> and <strong>Mermaid</strong> exports — from the palette for the whole graph, from a view's 📤 menu for <em>what you are looking at</em>. DOT gives Graphviz one <code>subgraph</code> per folder with node width from the file size; GraphML gives Gephi, yEd and NetworkX typed <code>&lt;key&gt;</code>s with folders as an attribute or as nested graphs; Mermaid gives a README a <strong>fenced Markdown document</strong> (a bare block would be joined into one endless line by the preview), capped at 300 nodes and Mermaid's own 500 edges. Same graph in, same text out — byte-deterministic, so a diff stays readable and a golden test can hold it.</p>
                <p><strong>🧩 C++ headers are parsed as C++.</strong> A <code>.h</code> used to be classified as C by its extension, which silently lost everything a C++ repository declares in its headers — on one real tree the C grammar found <strong>0 classes</strong> where the C++ grammar found 63. The language is now decided <strong>by the content</strong> (comments stripped first): <code>namespace</code>, <code>class</code>, <code>template</code>, access specifiers, <code>std::</code>, an out-of-class <code>Foo::bar(</code>, modern keywords. <code>extern "C"</code> and <code>__cplusplus</code> deliberately do <em>not</em> count — they mark C headers guarded for C++ use.</p>
                <p><strong>🔗 The call graph, finally usable.</strong> Every resolved call site was already in the database; the tools only spoke about files. Five tools now answer at the <strong>function</strong> level: <code>find_callers</code> / <code>find_callees</code> (call sites grouped per caller, with lines and a confidence — 1.0 local, 0.8 unique cross-file, 0.5 ambiguous target), <code>symbol_impact</code> (transitive callers with depth and call path), <code>trace_flow</code> (shortest cycle-safe path between two symbols) and <code>find_entry_points</code>. The graph is static and records free-function calls plus <code>this.</code>/<code>self.</code> calls: a method called on an arbitrary object is invisible, and an empty result says so.</p>
                <p><strong>✅ The gate: a verdict, not a dashboard.</strong> <code>node out/gate.js</code> (or the MCP tool <code>gate</code>, or <strong>Aura: Run Gate</strong>) evaluates <code>.aura/gate.json</code> and <strong>exits non-zero</strong>: per-file budgets (cognitive, complexity, fan-in, fan-out, lines), counts (cycles, dead exports, unresolved ratio) and the architecture rules. A <strong>ratchet, not a wall</strong>: <code>.aura/gate-baseline.json</code> freezes what exists and the gate fails only on <strong>growth</strong>; only <code>--update-baseline</code> can freeze, and never over MCP — an agent must not absolve its own failures. Exit codes <code>0</code> pass, <code>1</code> rule broken, <code>2</code> invalid configuration or a <strong>stale</strong> analysis. <code>--base origin/main</code> judges only what a pull request touches.</p>
                <p><strong>📥 Imported metrics — a column Aura does not compute.</strong> <strong>Aura: Import Metrics…</strong> reads <code>lcov.info</code>, Istanbul (<code>coverage-summary.json</code> / <code>coverage-final.json</code>), <code>eslint -f json</code>, and any CSV/JSON shaped <code>path,metric,value</code> — which is how a Sonar export arrives. The columns live in <code>.aura/metrics.json</code>, because the graph database is rewritten by every analysis; importing again replaces <strong>per column</strong>. <strong>Absent is unknown, never zero</strong>: a file with no coverage is grey, not the bottom of the ramp, and <code>coverage != 0</code> does not match it; a value older than the file is flagged <strong>stale</strong>. The mapping is never silent — read, matched, normalised, remapped, out of scope, unknown — and the columns are queryable (<code>coverage &lt; 80 and cognitive &gt; 40</code>), paintable in the heatmap and returned by <code>explain_file</code>.</p>
                <p><strong>📊 One status bar, at the bottom of every object view.</strong> Two zones instead of five invented counter lines: on the left what is <strong>selected</strong> (<code>path · LOC · ccx · cog · in · out</code>, with ⌖ focus in the graph and ↗ open in the editor), on the right what the view <strong>shows</strong> (<code>⌕ query · 142 / 303 files · N cycles · M dead exports · R % resolved</code>). A zero is not written, an unmeasured resolution is not written <code>0 %</code>, and the bar owns no state — each view pushes its counters. And the analysis stops scanning the report a coverage run writes: <code>coverage/</code>, <code>.nyc_output/</code>, <code>htmlcov/</code> and the usual tool caches are out of scope, so producing the lcov no longer adds 109 generated HTML/JS/CSS files to the graph.</p>
                <h3>Previously in 1.6.2</h3>
                <p><strong>🧭 Aura, in the Explorer.</strong> A new <strong>Aura</strong> section sits under the file tree and reads the file you are editing: one card with its metrics, its <strong>risk score and the written reasons</strong> behind it, the <strong>complexity sparkline</strong>, its flags — <strong>cycle</strong>, <strong>dead exports</strong>, <strong>architecture violations</strong>, <strong>uncommitted</strong>, <strong>parse error</strong> — and the <strong>connection map</strong> the City inspector draws: dependencies on the right in blue, dependents on the left in amber. Switching editor tabs rebuilds the card, so there is nothing to select and nothing to point at one by one; clicking any name, the file's own or a neighbour's, opens it in the editor, <strong>◫ View in</strong> sends it to the <strong>3D graph</strong>, the <strong>City</strong> or the <strong>Treemap</strong> — the same menu as the detail panels — and <strong>💥 Blast</strong> shows what would break. With no analyzed file open it falls back to a <strong>repository summary</strong> — files, links, the riskiest files and how many are in cycles, dead, in violation or uncommitted. Everything comes from caches the host already keeps (graph, risk snapshot, <code>.aura/history</code> deltas), so it works with the Aura panel closed.</p>
                <h3>1.6.1</h3>
                <p><strong>🔍 A query language, and one palette for every view.</strong> One line asks the codebase a question — <code>complexity &gt; 20 and language == "typescript"</code>, <code>fanIn between 3 and 10</code>, <code>path contains "src/"</code>, <code>lastModified &lt; 30d</code>, field-to-field comparisons, <code>in</code>/<code>not in</code>/<code>startswith</code>/<code>endswith</code> — over <strong>30+ fields</strong>, with a <strong>▾ field list</strong> (<kbd>Ctrl</kbd>+<kbd>Space</kbd>). Three modes share the expression: <strong>Highlight</strong> dims, <strong>Filter</strong> hides (links included), <strong>Select</strong> hands the match set to the graph and releases it on Clear. The match set narrows the <strong>Treemap</strong>, the <strong>City</strong>, the <strong>Matrix</strong>, the <strong>Chord</strong>, <strong>Metrics</strong>, the <strong>Table</strong>, <strong>Risk</strong> and <strong>Co-change</strong>, each of which carries a <strong>🔍 Query</strong> button; saved queries keep a name you can rename inline, the aggregates under the count (<code>Σ loc · ⌀ complexity · max fanIn</code>) say what is in the set, and the palette is a floating window that keeps its position, stays open across tabs and survives a reload.</p>
                <p><strong>🖱️ Right-click a file, anywhere.</strong> In the six list views and on a <strong>City building</strong>, a <strong>left click selects</strong> and a <strong>right click opens the same three entries at the cursor</strong>: <strong>📄 Open source</strong>, <strong>✦ 3D Graph</strong> and <strong>🏙️ City</strong> — <strong>🗺️ Treemap</strong> from the City, where you already are. A plain click never opens anything, so a list is for reading; <kbd>Esc</kbd> or a click elsewhere closes the menu, and while it is open no hover tooltip floats over it.</p>
                <p><strong>💠 Centrality you can actually see.</strong> The glow alone shared the camera plane and the radius of the amber dirty ring and the note ring. The top 10 % PageRank files now also wear a <strong>tilted dashed orbit</strong> outside those rings and a <strong>moon</strong> circling it. Moons are phase-shifted per file, dropped above 240 haloed files, and frozen under <code>prefers-reduced-motion</code>.</p>
                <h3>Previously in 1.6.0</h3>
                <p><strong>🏙️ Code City — a new tab.</strong> The same graph read as a city: every file is a <strong>building</strong>, its height is the metric you pick (cognitive by default, or cyclomatic, lines, fan-in, fan-out, PageRank or <strong>risk</strong>), its footprint its size, its district its folder. It has its own scene and camera, so orbiting the city never touches the 3D graph. The <strong>hot band</strong> — 5 % of the buildings, min 3, max 20 — takes the red end of the ramp and a <code>#1…#N</code> badge; everything else is muted, and documentation, data, config and assets are drawn as <strong>grey glass</strong>, outside the ranking. <strong>Click</strong> to read a building (white = selected, blue = it depends on, amber = depends on it, purple = both), <strong>double-click</strong> to open the file, click a district plate to drill into a folder, or switch to <strong>function granularity</strong> for one tower per function. The inspector carries the metrics, the risk score with its reasons, the complexity sparkline and a mini relation map. A floating <strong>🗺️ Map</strong>, <strong>🌀 Warps</strong> scoped to the City and <strong>📤 Export</strong> → PNG or a <strong>1600×900 postcard</strong> come with it.</p>
                <p><strong>🛡️ Risk score v2.</strong> A hotspot is <em>reworked</em>, not merely <em>changed</em>: the git half of the score now weighs the <strong>volume of lines rewritten</strong> relative to the file's size, <strong>recency</strong>, the number of <strong>authors</strong> and the share of <strong>bug-fix commits</strong>. The structural half stays dominant on purpose.</p>
                <p><strong>🧭 One interface, everywhere.</strong> Every tab wears the same toolbar shell; the 3D-only controls (map, warps, export, link) left the global top bar for the graph's own bar, so nothing on screen pretends to apply to a tab it does not. Warps, communities and both minimaps are one floating-window type, each remembering its position and whether it was open. <strong>📤 Export</strong> lists what the current view can actually produce — <strong>every</strong> tab has one now: CSV for Treemap, Matrix (Markdown), Chord (SVG + CSV), Timeline, Table and Co-change, Markdown for Metrics, and the report buttons of Risk and Architecture unchanged — and the four bespoke cross-view buttons became a single <strong>◫ View in</strong> menu, alongside <strong>↗ Open</strong>.</p>
                <h3>Previously in 1.5.2</h3>
                <p><strong>🧩 Script tags are dependencies too.</strong> Files loaded as a plain <code>&lt;script&gt;</code> expose a namespace and read each other's through it. Aura pairs every <code>window.X</code> / <code>globalThis.X</code> definition with its reads straight from the AST (comments and strings never count) and emits a cyan <code>global-use</code> edge at confidence <strong>0.6</strong> — the <code>script</code> edge says “loaded by”, <code>global-use</code> says “used by”. Fan-in, blast radius and cycles now treat <code>sprites.js</code> and the rest of the satellites as the connected module they are; the <strong>Edge confidence</strong> slider hides them above 0.6, and incremental saves keep the index current.</p>
                <p><strong>🎯 Files that come back no longer pile up in the middle.</strong> A filter change never starts a live settle: re-admitted files are <strong>seeded next to their already-placed neighbours</strong> at the graph's own spacing (0.6 × the median settled edge length, capped at 5 % of the scene), or <strong>grouped by folder</strong> when they have none, and a batch of 5+ files gets a <strong>synchronous reflow</strong> in the data digest. Calibrated on two real repositories: p90 edge 436 → 225 units on ThorV2, worst stranded edge 1300 → 457.</p>
                <p><strong>⚡ Silent layout changes.</strong> The <strong>Spread</strong> slider, the DAG toggle and the spread restore settle with a 20-tick warmup (160 ms debounce) before the first paint — same equilibrium, no drift, no visible wobble. And the camera no longer zooms out 1.5 s after loading: the view stays where it starts, and <strong>Recenter</strong> (<kbd>F</kbd>) still fits everything when you ask for it.</p>
                <p><strong>🏛️ Layer globs and editor repaired.</strong> Matching is <strong>case-insensitive</strong>, so a rule whose casing differs from the checkout no longer matches zero files silently (0 → 31 on the repository that exposed it); each row shows its file count with a live <strong>⚠ 0 file</strong> warning, <strong>＋ Add layer</strong> seeds a valid <code>layer-1</code> → <code>src/layer-1/**</code>, deleting a layer drops its orphan deny rules, and a disabled <strong>Save</strong> explains itself in its tooltip.</p>
                <p><strong>🤖 Four new agent tools</strong> — <code>build</code> (is the graph still in sync with <code>HEAD</code>?), <code>explain_file</code> (one-call file briefing), <code>hotspots_in_changes</code> (risk inside the working tree or a branch diff) and <code>list_repositories</code> (repo and worktrees) — bringing the MCP server to <strong>22 tools</strong>, every hit carrying <code>file</code>, <code>line</code> and a ready-to-cite <code>anchor</code>, plus operating instructions sent on connect.</p>
                <p><strong>🐞 Fixed:</strong> the symbol-search <strong>ripple was invisible</strong> (its sprite was destroyed one frame after creation by the node rebuild — it now lives in the scene, waits for the camera flight to land and lasts 1.2 s), a <strong>Save button that could go dead</strong> in the layers editor, globs that silently matched zero files on a differently-cased checkout, nodes piling up after a filter change, and an unwanted zoom-out on load.</p>

                <h2 class="help-block">What you can do</h2>
                <h3>🖱️ Interactive Exploration</h3>
                <table class="help-table">
                    <tr><td><kbd>Click</kbd></td><td>Select node, show detail panel, focus camera (distance set by <code>auraVisualizer.focusDistance</code>)</td></tr>
                    <tr><td><kbd>Double-click</kbd></td><td>Open file in VS Code editor</td></tr>
                    <tr><td><kbd>Right-click</kbd></td><td>Pin focus — isolate file + neighbors up to N depth</td></tr>
                    <tr><td><kbd>Shift+Right-click</kbd></td><td>Blast radius — show impact (all dependents) with depth coloring</td></tr>
                    <tr><td><kbd>Shift+Click</kbd></td><td>Multi-select — aggregate stats for multiple files</td></tr>
                    <tr><td><kbd>Scroll</kbd></td><td>Zoom in / out</td></tr>
                    <tr><td><kbd>Drag</kbd></td><td>Rotate the 3D view</td></tr>
                    <tr><td><kbd>Hold LMB / RMB</kbd></td><td>Pilot mode — fly forward / backward while looking around</td></tr>
                    <tr><td><kbd>Background click</kbd></td><td>Clear all selections</td></tr>
                </table>
                <p><strong>Focus distance</strong> — how far from the node the camera parks when you focus it: a click, a search jump, a CodeLens focus, a breadcrumb restore or the 👁 follow editor. <code>auraVisualizer.focusDistance</code> (40–400 scene units, default <strong>120</strong>) or the <strong>Focus distance</strong> slider in ⚙️ Settings: lower for a tight close-up, higher to keep the surrounding neighbourhood in view. Edge clicks size their own framing instead, and warps / view links replay their stored pose.</p>
                <h3>🎹 Keyboard Shortcuts</h3>
                <table class="help-table">
                    <tr><td><kbd>Ctrl+K</kbd></td><td>Open the query palette</td></tr>
                    <tr><td><kbd>F</kbd></td><td>Fit to view / recenter</td></tr>
                    <tr><td><kbd>L</kbd></td><td>Toggle node labels</td></tr>
                    <tr><td><kbd>G</kbd></td><td>Toggle directory groups</td></tr>
                    <tr><td><kbd>H</kbd></td><td>Cycle heatmap modes</td></tr>
                    <tr><td><kbd>P</kbd></td><td>Toggle path-finding mode</td></tr>
                    <tr><td><kbd>D</kbd></td><td>Toggle DAG layout</td></tr>
                    <tr><td><kbd>O</kbd></td><td>Highlight orphan files</td></tr>
                    <tr><td><kbd>X</kbd></td><td>Toggle dead code visualization</td></tr>
                    <tr><td><kbd>C</kbd></td><td>Toggle circular dependencies</td></tr>
                    <tr><td><kbd>1</kbd>–<kbd>5</kbd></td><td>Set pinned focus / blast depth</td></tr>
                    <tr><td><kbd>V</kbd></td><td>Toggle timeline compare mode (dual slider)</td></tr>
                    <tr><td><kbd>I</kbd></td><td>Toggle timeline impact cascade</td></tr>
                    <tr><td><kbd>←</kbd> <kbd>→</kbd></td><td>Timeline: previous / next commit</td></tr>
                    <tr><td><kbd>Space</kbd></td><td>Toggle pilot mode (free flight)</td></tr>
                    <tr><td><kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>1</kbd>–<kbd>9</kbd></td><td>Fly to the warp point on that quick slot</td></tr>
                    <tr><td><kbd>Backspace</kbd> / <kbd>Alt</kbd>+<kbd>←</kbd></td><td>Navigation trail: back to the previous place</td></tr>
                    <tr><td><kbd>Escape</kbd></td><td>Reset all selections and modes (in pilot: exit the flight)</td></tr>
                </table>
                <h3>🧭 Navigation Trail</h3>
                <p><strong>Off by default</strong> — enable it with <code>auraVisualizer.breadcrumbs</code> or the <strong>Navigation trail</strong> checkbox in ⚙️ Settings. Once on, every jump — a file click, a search hit, a CodeLens focus, a pin, a blast radius, an applied query, a warp or a shared view — is recorded on a thin strip over the graph: <code>⟡ extension.ts › 📌 Pinned: codelens.ts › 🔍 layer=web › 🌀 Architecture</code>. Click a chip to <strong>return</strong> to that place (selection, pin/blast mode, query, tab and camera pose) and drop everything after it; <strong>⟵</strong>, <kbd>Backspace</kbd> or <kbd>Alt</kbd>+<kbd>←</kbd> steps back one place.</p>
                <p>Consecutive duplicates are collapsed and the last <strong>20</strong> places are kept, so clicking the same file twice never fills the trail. Entries store <strong>ids and numbers only</strong> — never live node or Three.js objects — so a re-analysis can never leave a dead reference behind. The strip stays hidden until there is a second place to go back to; <strong>✕</strong> clears it, and <kbd>Esc</kbd> records a <strong>Reset</strong> place so even a full reset is reversible. Unlike 🌀 Warps (named, persisted poses) and 🔗 View links (shared views), the trail is the session's own history.</p>
                <h3>🔎 Find Symbol</h3>
                <p>The top-right search box lists files first, then matching <strong>symbols</strong> (⚡ <code>path:line</code>): clicking a symbol explodes its file, selects the exact function and, once the camera has landed, fires a <strong>one-shot ring</strong> around it — a light-blue pulse that grows and fades in ~1.2 s, then removes itself. From anywhere in VS Code, <strong>Aura: Find Symbol…</strong> opens a QuickPick over the whole symbol index — kind chips (<code>function (82)</code>, <code>method (140)</code>…) as the first rows, live filtering, ↑↓ then Enter to jump to the exploded symbol.</p>
                <h3>🌀 Warp Points</h3>
                <p>Save named camera bookmarks of the 3D view: the <strong>🌀 Warps</strong> toolbar button opens the floating panel; its <strong>📌</strong> button captures the current pose (camera position + view target + orientation). Click a warp to fly there (smooth 800 ms tween), re-capture or rename it, and assign quick slots — <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>1–9</kbd> flies back from anywhere (plain <kbd>Alt</kbd>+<kbd>digit</kbd> is captured by VS Code). The <strong>🏠 Home</strong> row returns to the default fit-to-view pose.</p>
                <p>Warps are stored in <code>.aura/warps.json</code> — local to your workspace, never committed.</p>
                <p>The command palette has <strong>Aura: Add Warp Here</strong>: it opens the same naming modal on the current camera pose, so a bookmark can be captured without reaching for the panel.</p>
                <h3>🚀 Pilot Mode (free flight)</h3>
                <p>The <strong>🚀 Pilot</strong> toolbar button switches to free-flight navigation: <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> move (camera-relative — physical key layout, so AZERTY gets ZQSD), <kbd>Q</kbd>/<kbd>E</kbd> down/up, mouse look (click locks the pointer), mouse wheel adjusts the speed, <kbd>Shift</kbd> boosts. Hold the <strong>left mouse button</strong> to fly forward and the <strong>right button</strong> to fly backward — steer by looking; keys keep working in parallel. Press <kbd>Esc</kbd> to exit — or simply hit <kbd>Space</kbd> to toggle pilot mode on/off. The orbit controls take over seamlessly at the exact same view. Flight speed, smoothing, mouse sensitivity and Y-inversion live in <strong>⚙️ Settings</strong>.</p>
                <p><strong>🎮 Gamepad</strong> (DualSense, DualShock, Xbox — any pad reporting the W3C <em>standard</em> mapping, on by default): <strong>left stick</strong> translates, <strong>right stick</strong> looks (its rate follows the mouse-sensitivity setting), the analog <strong>L2</strong> descends and <strong>R2</strong> boosts proportionally to the trigger travel. <strong>✕</strong> resets the camera to a full-graph overview, a <strong>touchpad click</strong> re-aims at the graph centre without moving, <strong>d-pad ↑/↓</strong> step the speed multiplier (like the wheel), <strong>Options</strong> resets it to ×1 and <strong>○</strong> leaves the flight. Sticks pass a 15% deadzone and a response curve so fine nudges stay precise, and keyboard + pad inputs add up. Pads are only polled while flying — and a browser hides a pad until one of its buttons has been pressed once with the window focused. Turn it off with <code>auraVisualizer.gamepadEnabled</code> or the <strong>⚙️ Settings</strong> checkbox.</p>
                <h3>👁 Follow Editor</h3>
                <p>When you switch editor tabs, the camera flies to the matching file and selects it exactly like a click — same glow, explorer selection and detail panel, at a fixed 120-unit close-up. This keeps the node readable even from a far overview and avoids creeping closer when alternating files. The <strong>👁</strong> toolbar button toggles it; any manual orbit, pan or zoom pauses following so the camera never fights you — click 👁 again to resume. The choice is saved in the view state and as the <code>auraVisualizer.followEditor</code> setting.</p>
                <h3>🔍 Query Filter</h3>
                <p>The <strong>🔍 Query</strong> button (graph bar) or <kbd>Ctrl+K</kbd> / <kbd>Cmd+K</kbd> opens a <strong>floating palette</strong> — it never takes height away from the graph, it opens centred the first time and reopens where you left it. Type a boolean expression over node metrics, e.g. <code>complexity &gt; 20 AND fanIn &gt; 5</code>: results apply <em>as you type</em>, in every mode, with no Apply button. The summary line reads <code>N / M files · P%</code>.</p>
                <p><strong>Modes</strong> — <em>Highlight</em> dims what does not match, <em>Filter</em> hides it, <em>Select</em> multi-selects it; each one is live, and leaving Select hands back the files it had selected so the next mode starts clean. While a query is applied a chip in the graph bar recalls it (<code>🔍 expression · N files · mode</code>): click to reopen the palette, <code>✕</code> to clear. The palette belongs to the tabs that list files — the <strong>3D graph</strong> and the <strong>Table</strong> (its bar carries the same <strong>🔍 Query</strong> button) — and nowhere else: any other view hides it and coming back brings it up again. The <strong>▾</strong> at the right of the expression (or <kbd>Ctrl</kbd>+<kbd>Space</kbd>) opens the field list on demand — all 30 names, even on an empty field. <strong>⭐ Save</strong> stores the pair: the <strong>name</strong> field (first, and focused when the palette opens, so typing a name never summons the field list) and the expression — left empty the name is generated (<code>Query 3</code>), never a copy of the expression. A saved query is an expression, not a mode — clicking a row never changes Highlight / Filter / Select. Saving under a name that already exists <em>updates</em> that query instead of adding a twin. <strong>📚 Saved</strong> unfolds the list inside the palette — click a row to apply, <code>✏️</code> renames it in place (<kbd>Enter</kbd> saves, <kbd>Esc</kbd> cancels), <code>✕</code> deletes it.</p>
                <p><strong>Fields:</strong> <code>complexity</code>, <code>cognitive</code>, <code>loc</code> / <code>linesofcode</code>, <code>fanin</code> / <code>fanout</code>, <code>size</code>, <code>mtime</code> / <code>lastmodified</code>, <code>symbols</code> / <code>symbolscount</code>, <code>deadexports</code>, <code>cochange</code>, <code>churn</code>, <code>language</code>, <code>name</code>, <code>path</code>, <code>group</code>, <code>extension</code>, <code>community</code>, <code>layer</code>, <code>archviolations</code>, and flags <code>isorphan</code> / <code>isdead</code> / <code>incycle</code> / <code>ispinned</code> / <code>dirty</code> / <code>hasnote</code> / <code>stalenote</code> / <code>isarchviolator</code>. The <strong>▾</strong> lists them all.</p>
                <p><strong>Operators:</strong> <code>==</code>, <code>!=</code>, <code>&gt;</code>, <code>&lt;</code>, <code>&gt;=</code>, <code>&lt;=</code>, <code>~</code> (regex), <code>!~</code>, <code>in [ ... ]</code>, <code>not in [ ... ]</code>, <code>contains</code>, <code>startswith</code>, <code>endswith</code> — and their negations <code>not contains</code> (<code>does not contain</code> is accepted too), <code>not startswith</code>, <code>not endswith</code> — plus <code>between … and …</code>, <code>AND</code> / <code>OR</code> / <code>NOT</code>.</p>
                <p><strong>Field to field:</strong> a bare identifier naming a field compares two metrics of the same file — <code>fanIn &gt; fanOut</code>, <code>complexity &gt;= cognitive</code>. A quoted string always stays a literal. <strong>Aggregates:</strong> under the match count the palette sums the matched set — <code>Σ loc</code>, <code>⌀ complexity</code>, <code>max fanIn</code>.</p>
                <p><strong>Modes:</strong> <strong>Highlight</strong> (dim non-matching), <strong>Filter</strong> (hide non-matching), <strong>Select</strong> (multi-select). Press <strong>⭐</strong> to save a query and <strong>📚</strong> to reopen saved ones.</p>
                <h3>🧭 Aura in the Explorer</h3>
                <p>The <strong>Explorer</strong> carries an <strong>Aura</strong> section under the file tree: a card on the file you are editing, built from the 3D detail panel's metrics and the City inspector's risk block. It needs no tab and no panel — the numbers come from caches the host already keeps.</p>
                <p><strong>What the card says:</strong> the file name and folder (click to open it), <code>LOC · complexity · cognitive · fan-in / fan-out</code>, then only the flags that are true — <code>✏ modified</code>, <code>⚠ parse error</code>, <code>⟳ N cycles</code>, <code>☠ N dead exports</code>, <code>🏛 N violations</code>. Under them the <strong>risk score</strong> with its bucket, the <strong>written reasons</strong> and the <code>commits · rewritten · fixes · authors</code> line, plus the <strong>complexity sparkline</strong> and its <code>▲ +N/30d</code> badge — the same ramp, geometry and tooltip as the Risk tab and the City inspector.</p>
                <p><strong>Connections</strong> is the City inspector's map: the file in the middle, its <strong>dependencies on the right in blue</strong>, its <strong>dependents on the left in amber</strong> — one dot per file, the path and the edge type on hover, and a click <strong>opens that file</strong>. Documentation references are counted apart: a page that mentions a file is not a dependency. <strong>◫ View in</strong> sends the file to the <strong>3D Graph</strong>, the <strong>City</strong> or the <strong>Treemap</strong>, and <strong>💥 Blast</strong> closes the card.</p>
                <p>Switch editor tabs and the card follows; open nothing analyzed and it becomes a <strong>repository summary</strong> — files, links, the riskiest three with their scores, and how many files are in cycles, dead, in violation or uncommitted.</p>
                <h3>⚠️ Resolution Report</h3>
                <p>Click the <strong>⚠ chip</strong> in the graph bar — or run <strong>Aura: Export Resolution Report</strong> — to read what the analysis could <em>not</em> see. Six rubriques, each collapsible: <strong>Read</strong> (files analysed, entries skipped by directory, extensions Aura does not analyse, unreadable files), <strong>Parsed</strong> (clean vs failed, with the reason and a clickable path), <strong>Resolved</strong> (per relation type: <code>import 2 811 / 2 929</code>, <code>call</code>, <code>heritage</code>), <strong>Guessed</strong> (the relations matched by <code>suffix</code>, <code>basename</code> or <code>ambiguous</code> rather than exactly), <strong>Not resolved</strong> (a code per reason with samples) and <strong>What this cannot say</strong> (external dependencies, dynamic calls, macros, skipped files).</p>
                <p>A clean repository shows no chip: the door stays shut when there is nothing behind it. The counters are stored <strong>per file</strong> in <code>.aura/graph.db</code> and swapped on every incremental rebuild, so the report is never frozen at the last full scan. Agents get the same data through <code>get_resolution</code>, and every MCP answer carries a compact <code>coverage</code> block with a warning when an empty result is not a proof of absence.</p>
                <h3>🗺️ Minimap</h3>
                <p>Toggle with the <strong>🗺️ Map</strong> button. Shows a top-down overview of all nodes. The white rectangle indicates the camera viewport. Click on the minimap to navigate. Drag the header to reposition.</p>

                <h2 class="help-block">What you can read</h2>
                <h3>🗂️ Detail Panel</h3>
                <p>The detail panel is organized into collapsible sections: <strong>📋 File details</strong> groups metrics, <strong>Ask Aura</strong> actions and <strong>📝 Note</strong>; <strong>Symbols</strong>, <strong>Dependencies</strong> and <strong>Dependents</strong> use readable cards. Empty sections (no symbols, no dependency, no dependent) are hidden automatically, and every section can be folded from its header.</p>
                <p><strong>🔗 Transitive imports</strong> and <strong>📥 Transitive dependents</strong> go further when you expand them: the closure is computed on demand (<code>Imports 42 files · depth 4</code>), the <strong>deepest chain</strong> is printed (<code>a.ts → b.ts → d.ts</code>) and every file gets a depth badge — direct ones in bold, click to select. Cycle-safe, capped at 500 files; <code>auraVisualizer.transitiveDepth</code> (1–10) sets how many hops are followed.</p>
                <h3>🏙️ Code City</h3>
                <p>The <strong>🏙️ City</strong> tab is the same graph read as a city, in its own scene with its own camera. Every file is a building; the bar chooses what each channel encodes — <strong>height</strong> (cognitive by default, or cyclomatic, lines, fan-in, fan-out, PageRank, risk), <strong>footprint</strong> (√ by default, or linear, log), <strong>colour</strong> (the height ramp, the risk score, the language, the layer, the district) and <strong>districts</strong> (folder, layer, community). The <strong>mapping</strong> dropdown switches between quantiles, linear and thresholds.</p>
                <p><strong>Reading it.</strong> The <strong>hot band</strong> — 5 % of the buildings, never fewer than 3 nor more than 20 — takes the red end of the ramp and a <code>#1…#N</code> badge; the rest of the city is muted so the eye only goes where it matters. Documentation, data, config and assets are drawn as <strong>grey glass</strong> and never ranked. District names hang off the <strong>edge of the plan on leader lines</strong> and are hidden by the buildings in front of them.</p>
                <p><strong>Selection.</strong> <kbd>Click</kbd> a building: it turns <strong>white</strong>, the files it depends on turn <strong>blue</strong>, the files that depend on it turn <strong>amber</strong>, files in both directions turn <strong>purple</strong>, and everything else dims — outlines included. <kbd>Double-click</kbd> opens the file in the editor (at its line when the city shows functions). Clicking a <strong>district plate</strong> drills into that folder; the breadcrumb and the child chips at the bottom walk back out.</p>
                <p><strong>Scale.</strong> With <strong>function granularity</strong> every function is a tower and the file becomes the district. The city grows with the <strong>square root</strong> of its building count while the ground keeps a <strong>fixed grid</strong>, so the streets stay a ruler; above <strong>1 500</strong> buildings contact shadows switch themselves off.</p>
                <p><strong>Furniture.</strong> <strong>🗺️ Map</strong> is a floating plan of the whole city with the camera footprint (<strong>⟲</strong> reframes it), <strong>🌀 Warps</strong> are camera bookmarks <strong>scoped to the City</strong> — a pose saved here is not offered in the graph — and <strong>📤 Export</strong> writes a <strong>PNG</strong> or a <strong>1600×900 postcard</strong> with a caption. The legend (bottom left) carries the switches for <strong>district names</strong>, <strong>rank badges</strong> and <strong>shadows</strong>. The inspector's action bar has <strong>↗ Open</strong> (the same as double-clicking) and <strong>◫ View in</strong> to send the file to the 3D Graph or the Treemap.</p>
                <h3>🌡️ Heatmap Modes</h3>
                <table class="help-table">
                    <tr><td><strong>Off</strong></td><td>Color by programming language</td></tr>
                    <tr><td><strong>Complexity</strong></td><td>Cyclomatic complexity (branching, loops)</td></tr>
                    <tr><td><strong>Cognitive</strong></td><td>Highest per-function cognitive complexity in the file (JS/TS/TSX, Python, C/C++, Java, Go, Rust, Kotlin, Swift, C#, PHP, Lua, Bash)</td></tr>
                    <tr><td><strong>Fan-in</strong></td><td>How many files depend on this file</td></tr>
                    <tr><td><strong>Fan-out</strong></td><td>How many files this file depends on</td></tr>
                    <tr><td><strong>Lines of Code</strong></td><td>File size</td></tr>
                    <tr><td><strong>Churn (commits)</strong></td><td>Git commit count per file (needs Time Travel scan)</td></tr>
                    <tr><td><strong>Co-change</strong></td><td>Strongest temporal-coupling score per file (needs Time Travel scan)</td></tr>
                    <tr><td><strong>Last Modified</strong></td><td>File modification time</td></tr>
                    <tr><td><strong>Communities</strong></td><td>Architectural modules (Louvain algorithm)</td></tr>
                </table>
                <h3>🧩 Community Detection</h3>
                <p>Communities are computed once from the <strong>code-only</strong> Louvain snapshot and shared by the palette, <code>@aura</code> and MCP. Documentation nodes and <code>doc-reference</code> edges stay visible in the graph but are excluded from communities, fan-in, PageRank and risk. Each card shows the full <strong>hub path</strong>, the code file count and the number of files currently visible after filters. Use <strong>✏️</strong> to rename a community (persisted; empty restores the hub path) and <strong>✨</strong> to ask Aura with that exact membership. Use the floating palette to toggle communities on/off. Documentation nodes stay in the graph with <strong>yellow labels</strong> so they remain visually distinct from code.</p>
                <h3>☠️ Dead Code & Exemptions</h3>
                <p>The <strong>☠️ Dead</strong> filter and the detail panel show unused exports. Framework-owned entry points and callbacks are exempted by default: <code>main</code>, VS Code lifecycle, React components, Vue hooks, SwiftUI <code>body</code>, Java servlet methods, Unity callbacks, Arduino <code>setup</code>/<code>loop</code> and test files. Exempted symbols remain visible with their reason. Custom rules are edited from <strong>⚙️ Settings → Dead code exemptions</strong> in a structured editor (reason, names, regex, globs, languages, kinds, ordering) validated before saving; they are stored in <code>.aura/dead-code.json</code> and defaults always stay active.</p>
                <h3>💥 Blast Radius</h3>
                <p><kbd>Shift+Right-click</kbd> on a file to see all files that transitively depend on it. Nodes are colored by depth of impact: White (source) → Red → Orange → Yellow → Green.</p>
                <p>The same analysis starts from your code: right-click changed files in <strong>Source Control</strong>, or use the <strong>radio-tower icon in the editor title</strong>, the <strong>editor</strong> right-click menu and the Explorer context menu. Selecting several files in Source Control seeds the <strong>multi-seed cascade</strong> — every selected file at depth 0, their dependents colored by depth. Files outside the workspace or outside the analyzed graph are skipped, and the panel only opens when at least one file matches.</p>
                <h3>▶ Flow Trace</h3>
                <p>In the detail panel, click the <strong>▶</strong> button next to a function to trace its outgoing call chain across files. Files light up progressively by call depth.</p>
                <h3>🧠 Function Metrics</h3>
                <p>For <strong>JavaScript/TypeScript/TSX, Python, C/C++, Java, Go, Rust, Kotlin, Swift, C#, PHP, Lua and Bash</strong>, Aura computes metrics per function from the AST. The detail panel shows a <code>cog N · MI N</code> chip next to each function; hover it for cyclomatic complexity, Halstead volume and function length. The <strong>📋 Table</strong> has a sortable <strong>Cog. max</strong> column (highest cognitive score among the file's functions), and the <strong>🧠 Cognitive</strong> heatmap colors files by that maximum.</p>
                <ul>
                    <li><strong>Cognitive complexity</strong> follows the Sonar model: each flow break adds 1, nested structures add their nesting level, <code>else</code>/<code>else if</code> add 1 without an extra nesting penalty, and each change in a boolean sequence (<code>a &amp;&amp; b || c</code>) adds 1. Empty <code>else</code> blocks are ignored.</li>
                    <li><strong>Cyclomatic complexity</strong> is McCabe's count (branches, loops, cases, catch, logical operators).</li>
                    <li><strong>Halstead volume</strong> counts approximate operator/operand tokens in the function body; <strong>MI</strong> is the Maintainability Index (0–100, higher is better) derived from volume, cyclomatic complexity and length.</li>
                </ul>
                <h3>⑂ Function Flowcharts</h3>
                <p>Click the <strong>⑂</strong> button next to a function to open its <strong>flowchart</strong> — built on demand from the source AST (JS/TS/TSX, Python, C, C++). Conditions fork into <strong>T</strong>/<strong>F</strong> branches that re-join, loops get a framed body with a <strong>back edge</strong>, <code>switch</code> cases line up as columns, and <code>try</code>/<code>catch</code>/<code>finally</code> stack as labelled frames. <strong>Red dashed</strong> boxes are <strong>dead code</strong> (unreachable after a return/throw); the badge shows the function's <strong>cognitive complexity</strong>, <strong>maintainability index</strong> and <strong>decision count</strong>.</p>
                <p><strong>Click a step</strong> to open the file at its line, and click an underlined <strong>call chip</strong> (<code>↳ fn()</code>) to drill into the called function — the breadcrumb at the top walks back. <strong>⤓ SVG</strong> exports a standalone vector file, the window drags by its header and resizes from any edge or corner, and <kbd>Esc</kbd> closes it.</p>
                <h3>🔁 Symbol Cycles</h3>
                <p>Aura builds a function→function call graph from every resolved call site. <strong>Direct recursion</strong> (<code>walk() → walk()</code>) and <strong>mutual recursion</strong> (<code>parse() → validate() → parse()</code>) are shown in the detail panel's <strong>🔄 Symbol cycles</strong> section with the file and call line of every step, and the flowchart badge adds <strong>🔁 recursive</strong> or <strong>🔁 mutual recursion</strong>. Calls that resolve to several same-name candidates are marked <strong>ambiguous</strong> (confidence 0.5). Cycles are persisted in <code>.aura/graph.db</code> and exposed by the <code>find_cycles</code> MCP tool as <code>symbol_cycles</code>.</p>
                <h3>💠 PageRank Centrality</h3>
                <p>Aura computes a PageRank score over the structural <strong>code</strong> graph: a file is central when the files depending on it are themselves central. Documentation and <code>doc-reference</code> links are excluded. The detail panel shows the score, and the <strong>💠 Centrality</strong> toolbar button marks the <strong>top 10%</strong> most central code files with a soft violet halo, a <strong>tilted dashed orbit</strong> drawn outside the dirty and note rings, and a <strong>moon</strong> circling that orbit. The halo alone sat in the same plane and at the same radius as the amber dirty ring and the note ring, so the three washed each other out; the orbit is in a different plane and at a different radius, and the moon's motion is a cue no other indicator uses. Moons are phase-shifted per file so neighbours don't blink in lockstep, they are dropped above 240 haloed files (the dashed ring stays), and they freeze when the OS asks for reduced motion. The button is off by default to keep the graph readable and is saved with the view state.</p>
                <p>The optional <code>auraVisualizer.riskCentrality</code> setting replaces the fan-in percentile with the PageRank centrality percentile in the risk score (same 0.20 weight); the default is <code>false</code>, so existing scores are unchanged. <code>resolve_context</code> uses PageRank when the database provides it, falling back to fan-in otherwise.</p>
                <h3>📑 Tabbed Views</h3>
                <p>Switch between <strong>11 tabs</strong> in the tab bar, in this order, for different perspectives:</p>
                <table class="help-table">
                    <tr><td><strong>✦ 3D Graph</strong></td><td>Interactive 3D force-directed dependency graph</td></tr>
                    <tr><td><strong>🗺️ Treemap</strong></td><td>Files nested by directory, sized by LOC/complexity</td></tr>
                    <tr><td><strong>🏙️ City</strong></td><td>The same graph as a 2.5D city — one building per file, height = the metric you pick, footprint = its size, districts = its folder. Click to read, double-click to open, click a district plate to drill in</td></tr>
                    <tr><td><strong>🗑️ Matrix</strong></td><td>N×N Dependency Structure Matrix (DSM)</td></tr>
                    <tr><td><strong>🎵 Chord</strong></td><td>Dependency flows between groups (directories/languages/communities)</td></tr>
                    <tr><td><strong>📊 Metrics</strong></td><td>Bar charts of LOC, complexity, fan-in/out</td></tr>
                    <tr><td><strong>📈 Timeline</strong></td><td>Metric evolution over git history</td></tr>
                    <tr><td><strong>📋 Table</strong></td><td>Sortable, filterable file spreadsheet (LOC, complexity, cognitive max, fan-in/out, symbols)</td></tr>
                    <tr><td><strong>🛡️ Risk</strong></td><td>Codebase risk dashboard (health score, churn, bus factor)</td></tr>
                    <tr><td><strong>🏛️ Architecture</strong></td><td>Layer rules — violations by rule, Ca/Ce/instability per layer, aggregated cycles, unlayered files, baseline and Markdown export</td></tr>
                    <tr><td><strong>🔗 Co-change</strong></td><td>Temporal co-change pairs — files changing together without a direct dependency, with virtual graph links</td></tr>
                </table>
                <p><strong>Every list of files behaves the same way.</strong> In <strong>Treemap</strong>, <strong>Matrix</strong>, <strong>Metrics</strong> (top-file bars), <strong>Table</strong>, <strong>Risk</strong> and <strong>Co-change</strong>, a <strong>left click selects</strong> the file — the row lights up and the graph remembers it — and a <strong>right click opens a menu</strong> with the three ways out: <strong>📄 Open source</strong> (the editor), <strong>✦ 3D Graph</strong> (switches tab and selects the node) and <strong>🏙️ City</strong> (switches tab and selects its building). Nothing opens on a plain click any more, so a list can be read, sorted and compared without leaving the view. There is no separate double-click gesture to learn: one click selects, the menu acts. <kbd>Esc</kbd> or a click elsewhere closes the menu.</p>
                <p>The <strong>🏙️ City</strong> follows the same rule on its own canvas: a <strong>right click on a building</strong> selects it and opens the same menu, with <strong>🗺️ Treemap</strong> as the third entry — the City is where you already are. Empty ground keeps the native menu.</p>
                <h3>🏛️ Architecture Rules</h3>
                <p>Create or edit <code>.aura/arch-rules.json</code> from the <strong>🏛️ Architecture</strong> tab or <strong>⚙️ Settings → Architecture rules</strong>. The structured editor manages layers, deny targets, slices, cycles and exceptions with live validation; renaming a layer updates every rule. Layers are matched by glob (first match wins), deny rules follow the real dependency direction, <code>slices</code> isolate sibling feature folders, and <code>no-cycles</code> checks the aggregated file → layer graph.</p>
                <p>Only <strong>new</strong> violations alert once you baseline the current ones (<code>.aura/arch-baseline.json</code>). <strong>Ca</strong> = external files depending on a layer, <strong>Ce</strong> = external files it depends on, <strong>I = Ce / (Ca + Ce)</strong>. Documentation is outside the model: <code>.md</code> nodes and <code>doc-reference</code> edges are never evaluated.</p>
                <p>Query examples: <code>layer == domain AND archviolations > 0</code> and <code>isarchviolator</code>. The MCP tool <code>get_architecture_violations</code> exposes the same evaluation to AI agents.</p>
                <h3>✅ The Gate</h3>
                <p>Everything above <strong>detects</strong>; the gate <strong>refuses</strong>. <strong>Aura: Run Gate</strong> evaluates <code>.aura/gate.json</code> — per-file <strong>budgets</strong> (<code>cognitive</code>, <code>complexity</code>, <code>fanIn</code>, <code>fanOut</code>, <code>linesOfCode</code>), global <strong>counts</strong> (cycles, dead exports, unresolved ratio) and the architecture rules — and answers one verdict: pass or fail.</p>
                <p><strong>The baseline is a ratchet.</strong> A repository with 406 dead exports and 21 cycles fails any absolute threshold on day one, so the gate freezes what exists (<code>.aura/gate-baseline.json</code>) and only fails on <strong>growth</strong>. <code>--update-baseline</code> is the only way to freeze — never automatic, because accepting debt is a decision.</p>
                <p><strong>Scope and freshness decide more than the rules.</strong> <code>exclude</code> defaults to documentation and generated output (<code>out/</code>, <code>dist/</code>); without it a budget catches bundles. And a verdict must not rest on a stale graph or a database the editor is rewriting: the gate <strong>refuses to conclude</strong> then, with its own exit code. Same code for a broken <code>gate.json</code>.</p>
                <p>Three doors, one implementation: <code>node out/gate.js --root . --base origin/main</code> (exit <code>0</code> / <code>1</code> rule broken / <code>2</code> config or staleness), the MCP tool <code>gate</code> for agents — it never writes the baseline, so an agent cannot absolve itself — and the command above, which opens the Markdown report ready for a pull request.</p>
                <h3>📥 Imported metrics</h3>
                <p>Aura computes what it can read from the source, and <strong>refuses to invent the rest</strong>: coverage, lint findings and Sonar numbers are not in its model. <strong>Aura: Import Metrics…</strong> reads a file you already produce — <code>lcov.info</code>, an Istanbul <code>coverage-summary.json</code> or <code>coverage-final.json</code>, <code>eslint -f json</code>, or any CSV/JSON shaped <code>path,metric,value</code> — and attaches it to the files as an extra column.</p>
                <p>Columns live in <code>.aura/metrics.json</code>, <strong>not</strong> in <code>.aura/graph.db</code>: the database is rebuilt by every analysis, this file is not. Importing again replaces only the columns that file provides, so coverage and lint findings coexist on the same nodes. Nothing is written when no path matches, and the report always says how many paths were read, matched, <strong>normalised</strong> first (absolute path, another workspace root, a Sonar component key), remapped by suffix, out of scope or unknown — with the unknown count taken against the whole graph, not against the file.</p>
                <p><strong>An absent value is not zero.</strong> A file with no coverage entry is painted grey by the heatmap instead of the bottom of the ramp, <code>coverage &gt; 0</code> does not match it, and <code>coverage != 0</code> does not either. A value generated before the file was last modified is flagged <em>stale</em> in the tooltip. Then query it — <code>coverage &lt; 80 and cognitive &gt; 40</code> is the whole point — pick it in the heatmap selector (📥 prefix), and read it in <code>aura_explain_file</code> with its source, generation date and staleness. <strong>Aura: Clear Imported Metrics</strong> removes the file.</p>
                <p><strong>Producing the numbers no longer pollutes the graph.</strong> A vitest coverage run writes a 109-file HTML report next to the lcov, which used to land in the analysis as an island of orphans; <code>coverage/</code>, <code>.nyc_output/</code>, <code>htmlcov/</code> and the usual tool caches are now out of scope. Vendored code (<code>vendor/</code>, <code>target/</code>) stays scanned — a silent skip is worse than a noisy graph.</p>
                <h3>📊 The status bar</h3>
                <p>Every object view ends on <strong>one line, in two zones</strong>, because five views each used to invent their own counter line with their own wording. On the left, what is <strong>selected</strong>: <code>path · LOC · ccx · in · out</code>, with <strong>⌖</strong> to focus it in the 3D graph and <strong>↗</strong> to open it in the editor. On the right, what the view <strong>shows</strong>: <code>⌕ query · 142 / 303 files · 21 cycles · 91 % resolved</code>, plus a note when the view truncates (<code>top 400 shown</code>).</p>
                <p>A count that is zero is not written, and an unmeasured resolution is not written as <code>0 %</code> — the same rule as the imported columns. The selection zone appears only where the objects do not carry their own numbers (Treemap, Chord, Matrix); in the Table, the Metrics dashboard and the Risk tab the rows already say everything, so only the state zone is added. The City keeps its own richer line — building height and district — and gains the state zone.</p>
                <h3>🎵 Chord</h3>
                <p>Ribbons are dependency flows between groups — directories, languages, architecture layers or communities (the <strong>Group by</strong> selector). Ribbon thickness is the flow volume, and <strong>every ribbon is a gradient from the source colour to the target colour</strong>: which way the dependency leans is visible without opening the tooltip. <strong>Min flow</strong> hides ribbons below 2, 4 or 8, because on a large repository the long tail of one-dependency pairs drowns the signal.</p>
                <p>The <strong>🏷 Groups</strong> panel is a <strong>floating window of the same family as the 3D graph's palettes</strong> — sidebar background, hairline, rounded, shadowed, and <strong>dragged by its header</strong> with the drop position remembered. It lists every group with its colour, its file count and its <code>↑out ↓in</code> flows. <strong>Click a row — or its arc, or its label — to isolate a group</strong>: the isolation is sticky, unlike hover, and clicking again clears it. <strong>Shift+click adds another group to the isolation</strong> (Shift+click again takes it out) — three modules and their shared neighbours become one readable picture. Hovering crosses both halves: a row lights its ribbons, a ribbon lights its two rows. Arc labels are truncated to stay inside the view, and the panel always has the full name.</p>
                <p><strong>Click a ribbon</strong> to read the files behind it: the panel switches to the concrete pairs, both directions. A pair follows the rule of every list here — <strong>click focuses it in the 3D graph, right-click opens the shared file menu</strong> — and <code>← groups</code> brings the list back. In <strong>Group by: Directory</strong>, a group with sub-directories carries a <strong>↳</strong> button (or double-click its arc) to go one level deeper: the diagram re-groups on its children and <strong>↩ name</strong> climbs back, while the status bar says <code>in src/</code>. <strong>The SVG and CSV exports write what the screen shows</strong>: the drilled level, the min-flow threshold and the isolation all apply, and a dimmed ribbon is absent from the file rather than merely faded.</p>
                <h3>🛡️ Risk Map</h3>
                <p>Open the <strong>🛡️ Risk</strong> tab for a codebase health dashboard. It uses a transparent risk score: <code>100 × (0.21·complexity + 0.18·centrality + 0.08·fan-out + 0.12·cycle + 0.12·dead-code + 0.09·rewrite + 0.06·recency + 0.06·frequency + 0.05·authors + 0.03·fixes)</code> — the structural half stays dominant on purpose. <code>centrality</code> is fan-in, or PageRank when <code>auraVisualizer.riskCentrality</code> is on; <code>rewrite</code> is the volume of lines added and removed relative to the file's size today, <code>recency</code> weights a commit made today over one at the window's edge, and <code>fixes</code> is the share of commits whose message looks like a bug fix. Documentation is outside architectural risk: docs are not scored and <code>doc-reference</code> links do not inflate fan-in or PageRank. Exempted framework symbols are not counted as dead code.</p>
                <p>Complexity, fan-in, fan-out and churn are <strong>percentile ranks inside your repository</strong> (0 = lowest file, 1 = highest), so the score is a standing relative to this codebase. A <strong>History window</strong> selector (30 / 90 / 365 days) drives churn, scoring and explanations. Churn is <strong>rename-aware</strong>: files moved with <code>git mv</code> keep their history across the rename.</p>
                <p>High / Medium / Low file lists are collapsible, each row explains <em>why</em> a file scores that way, and clicking a file selects it in the 3D graph. The bar carries the same <strong>🔍 Query</strong> button as the other file views: the dashboard then describes <strong>the files the query matches</strong> — health, distribution, lists, scatter, bus factor and the exported report all narrow to them — while <strong>percentiles stay computed on the whole repository</strong>, so a file's score never changes because you typed a filter, and an empty match set says <code>—</code> instead of a flattering 100 % health. Also included: <strong>📈 Risk Trend</strong>, <strong>📈 Complexity Trend</strong> (per-file sparklines + slope), <strong>🔥 Recently Hot</strong> (last 30 days), <strong>📊 Churn × Complexity</strong> scatter (log scale), and <strong>👤 Bus Factor</strong> (files with a single author). Use <strong>📤 Export</strong> to write <code>.aura/risk-report.md</code>.</p>
                <p><strong>Complexity Trend</strong> is rebuilt from Time Travel commit deltas: a least-squares slope per 30 days plus R² flags files whose complexity keeps growing. The <strong>Trend</strong> column in the Table is sortable; adjust the threshold with <code>auraVisualizer.complexityTrendThreshold</code> (default 0.5 point / 30 days).</p>
                <h3>🔗 Temporal Co-change</h3>
                <p>The <strong>🔗 Co-change</strong> tab finds files that keep changing in the same commits <em>without</em> a direct import/dependency — an implicit contract (API + client, test + implementation, shared config…). Run Time Travel (⏱️) first so git history is available.</p>
                <p>Pairs are ranked by <strong>Jaccard</strong> = <code>cochanges / (A commits + B commits − cochanges)</code>; <strong>support</strong> is the share of analysed multi-file commits touching both files. Renames are followed, deletions and giant commits (&gt;50 files) are ignored. <strong>Show on graph</strong> adds virtual magenta links for the strongest pairs; the <strong>🔗 Co-change</strong> filter toggles them and the heatmap mode colors files by their strongest coupling score. Queries can use <code>cochange &gt; 0.6</code>.</p>

                <h2 class="help-block">Integrations &amp; details</h2>
                <h3>🤖 Where to Ask Aura</h3>
                <p>AI lives in <strong>VS Code Chat</strong>, not inside the graph panel. Mention <code>@aura</code> for grounded answers (<code>/explain</code>, <code>/impact</code>, <code>/path</code>, <code>/hotspots</code>, <code>/query</code>), or click any <strong>✨ Ask Aura</strong> button — file detail, clusters, community cards, layer cards, Risk dashboard, explorer context menu — to pre-attach the current view context. The old in-panel assistant (✨ tab button) has been removed: there is a single conversational surface. External agents reach the same deterministic evaluation through the <strong>Language Model tools</strong> and the built-in <strong>MCP server</strong> (29 tools).</p>
                <h3>🔗 Share a View</h3>
                <p><strong>🔗 Link</strong> (top bar) copies a <code>vscode://</code> link that reopens this exact view elsewhere: active tab, every filter, the camera pose (anchored to the files in view, like a warp) and the query expression. Paste it in a chat or an issue — opening it launches VS Code, opens Aura and applies the view once the graph is rendered. The payload is versioned, capped at 8 KB and fully validated: a corrupted link shows a message instead of breaking the panel.</p>
                <h3>⏳ Time Travel</h3>
                <p>Navigate git history commit by commit. Changed files are color-coded: <span style="color:#00ff88">● green</span> = added, <span style="color:#ff2080">● pink</span> = removed, <span style="color:#ffff00">● yellow</span> = modified. Edges follow the same scheme. Press <kbd>V</kbd> or click <strong>⇄</strong> to enter <strong>Compare mode</strong> with a dual slider to diff any two commits.</p>
                <p><strong>Reviewing a branch</strong> — run <em>Aura: Review Current Branch</em> (or the compare icon in the Source Control title bar): Aura reads <code>git diff main...HEAD</code> and shows a strip over the graph with the touched files, <code>+/−</code> lines and the complexity delta, seeds <strong>💥 Blast</strong> from those files and pre-fills <strong>⇄ Compare</strong> with the merge-base and HEAD.</p>
                <p><strong>Shallow clone</strong> — a <code>--depth 1</code> checkout (<code>actions/checkout</code>'s CI default) only has one commit, so churn, co-change and complexity trends would be silently underestimated. Aura detects it once per analysis (<code>git rev-parse --is-shallow-repository</code>, with a <code>.git/shallow</code> fallback) and shows a <strong>⚠️ banner</strong> at the top of this tab plus a caption under <strong>Codebase Health</strong> in the Risk tab, with <code>git fetch --unshallow</code> and a <strong>Copy</strong> button. Nothing runs behind your back, and the banner clears itself once the history is complete.</p>
                <h3>✏️ Git Working Tree</h3>
                <p>Files with uncommitted changes wear a thin <span style="color:#ffb300">● amber ring</span> in the graph — read straight from <code>git status</code> (modified, staged, untracked, renamed, conflicts). The detail panel shows the exact state on its <strong>Git</strong> line.</p>
                <p>The <strong>✏️ Dirty</strong> toolbar button filters the graph down to those files (nodes and links); the <code>dirty</code> flag does the same in queries. The VS Code status bar shows the risk of the file you are editing and switches to <strong>⚠ N hotspots in your changes</strong> when your changes touch high-risk files — click it to reveal them in the Risk tab. Deleted files are ignored, and <code>auraVisualizer.statusBar</code> turns every Aura badge off in one switch.</p>
                <h3>📝 Notes</h3>
                <p>Click a file node to annotate it: the detail panel's <strong>📝 Note</strong> section takes free text (up to 2 000 chars) plus one of five colors. Annotated files wear a <strong>pulsing note-colored ring + dot</strong> in the graph — animated, so they stay visible at any zoom.</p>
                <p>The <strong>📝 Notes</strong> toolbar button (next to ✏️ Dirty) shows / hides the indicators; the <code>hasnote</code> query flag finds annotated files. When a file is modified after its note was written, the note header shows <strong>⚠️ À revoir</strong>, the badge counts stale notes and <strong>✓ Mark reviewed</strong> refreshes the note timestamp. The <strong>⚠️ Stale</strong> filter isolates those files; <code>stalenote</code> does the same in queries. Notes are stored in <code>.aura/annotations.json</code> — local to your workspace, never committed.</p>
                <h3>📂 Directory Filtering</h3>
                <p>In the <strong>File Explorer</strong> panel, each directory has a checkbox to show/hide its files in the graph. Use the <strong>All</strong> / <strong>None</strong> buttons for batch selection. Directories are checked by default.</p>
                <h3>💬 Import Hover</h3>
                <p>Hover an <strong>import specifier</strong> (<code>from './x'</code>, <code>require('x')</code>, Python <code>import</code>, <code>#include</code>, Java/Kotlin, Go, Rust <code>use</code>, C# <code>using</code>, Ruby/PHP, Lua, Bash <code>source</code>) to get the target file's card in place: language, LOC, cyclomatic/cognitive complexity, fan-out/fan-in, architecture layer with its violations and the risk bucket. Three links follow — <strong>⟡ Focus in Aura</strong>, <strong>💥 Blast radius</strong>, <strong>📂 Open file</strong>.</p>
                <p>Specifiers resolve with the same confidence ladder as the graph edges (relative → exact → extension → path suffix → basename); an ambiguous or unknown import shows nothing, and arbitrary text never produces a hover. Metrics come from the in-memory graph, so it is instant, and <code>auraVisualizer.hover</code> turns the feature off.</p>
                <h3>🤖 Agent Context Files</h3>
                <p><strong>Aura: Generate Agent Context</strong> writes what an AI assistant never knows when it opens an unfamiliar repository: <code>.aura/hotspots.json</code> (the same <code>get_hotspots</code> payload the MCP server returns), <code>.aura/HOTSPOTS.md</code> (readable table — <code>.aura/</code> is git-ignored) and a short block inside <code>AGENTS.md</code>, <code>.github/copilot-instructions.md</code> or <code>CLAUDE.md</code> — the first one that already exists, in that order.</p>
                <p>The block sits between <code>&lt;!-- aura:begin --&gt;</code> and <code>&lt;!-- aura:end --&gt;</code> and lists the top 10 hotspots with their reasons plus the repository health line (cycles, dead exports, architecture violations). Regenerating replaces only what is between the markers, so the prose around it is never touched; only paths and metrics are written — never source code. If no instruction file exists the command offers to create <code>AGENTS.md</code>, and <code>auraVisualizer.agentContext</code> (off by default) refreshes everything silently after each analysis — that automatic path only updates a file that already exists.</p>
                <h3>🎛️ Command Palette</h3>
                <p>From anywhere in VS Code: <strong>Aura: Focus File in Graph…</strong> (fuzzy picker over analyzed files — path, language, directory, LOC, fan-in/out, layer, violations), <strong>Aura: Apply Saved Query…</strong> (replays a query saved from the query bar with its stored mode, most recent first), <strong>Aura: Add Warp Here</strong> (warp naming modal on the current camera pose), <strong>Aura: Import Metrics…</strong> (attach an external column) and <strong>Aura: Clear Imported Metrics</strong>. The file picker lists code only — documentation nodes are excluded — and caps at 5 000 entries.</p>
                <h3>🥽 VR (Quest headset)</h3>
                <p><strong>Aura: Start VR Server</strong> serves this workspace's <code>.aura/graph.db</code> to <strong>AuraVR</strong> — the same graph rebuilt for WebXR — and opens the <strong>Aura VR</strong> panel: the LAN address, an <strong>« Ouvrir dans le casque (adb) »</strong> button that opens it in Quest Browser from here, the three steps, and a <strong>QR code</strong> — which Quest Browser cannot read, so it is only useful from a phone or a scanner app. The panel opens by itself the first time the server is ready, and <strong>Aura: Start VR Server</strong> reopens it when the server already runs. The server is a child of the extension: <strong>Aura: Stop VR Server</strong> or closing the window stops it, and a re-analysis is picked up without restarting — the server re-reads the database when its revision changes.</p>
                <p>The first launch in a fresh checkout asks to run <strong>npm install</strong> in <code>vr/</code> once — the command does it for you, in a cancellable notification. It listens on <strong>8443</strong> (<code>auraVisualizer.vrPort</code>, next free port if busy) over <strong>HTTPS with a self-signed certificate</strong> that covers every LAN address of the machine: the Quest browser asks once, accept and continue. AuraVR lives in <code>vr/</code> of this repository and stays runnable on its own; when the extension is installed without it, point <code>auraVisualizer.vrServerPath</code> at a checkout.</p>
                <h3>⚙️ In-App Settings</h3>
                <p>The <strong>⚙️ button</strong> in the tab bar (next to 🔍 Query) opens a settings modal — changes apply instantly and are saved to your workspace settings. The rows are grouped into <strong>Graph &amp; links</strong>, <strong>Camera &amp; selection</strong>, <strong>Pilot &amp; gamepad</strong>, <strong>Risk &amp; analysis</strong> and <strong>Editors &amp; hints</strong>; the three bloom sliders appear only when the node effect is <em>bloom</em>.</p>
                <p>This help window works the same way: the <strong>contents column</strong> on the left is built from the section titles, and the <strong>search field</strong> above it filters the sections on their whole text — Escape clears it.</p>
                <table class="help-table">
                    <tr><td><strong>Risk history window</strong></td><td>30 / 90 / 365 days — drives the Risk Map, the status bar and hotspots</td></tr>
                    <tr><td><strong>PageRank centrality</strong></td><td>Use the PageRank percentile instead of fan-in in the risk score (off by default)</td></tr>
                    <tr><td><strong>Complexity trend threshold</strong></td><td>Complexity points per 30 days that flag a file as degrading</td></tr>
                    <tr><td><strong>Dead code exemptions</strong></td><td>Edit custom framework/test rules with the structured editor; stored in <code>.aura/dead-code.json</code>, defaults stay active</td></tr>
                    <tr><td><strong>Mouse rotation speed</strong></td><td>Slider 1–5 — speed when dragging the 3D graph</td></tr>
                    <tr><td><strong>Link style</strong></td><td>Straight or curved dependency edges (+ curvature)</td></tr>
                    <tr><td><strong>Selected node effect</strong></td><td>Glow halo or bloom post-processing (+ intensity / radius / threshold)</td></tr>
                    <tr><td><strong>Flight speed / smoothing</strong></td><td>Pilot mode base speed (scene-scaled) and acceleration damping</td></tr>
                    <tr><td><strong>Mouse look sensitivity / invert Y</strong></td><td>Pilot mode mouse-look feel</td></tr>
                    <tr><td><strong>Follow editor</strong></td><td>Fly to the active file; manual camera movement pauses it (👁)</td></tr>
                    <tr><td><strong>Auto-refresh on save</strong></td><td>Re-analyze changed files automatically</td></tr>
                </table>
                <p>The footer link opens the full <code>auraVisualizer.*</code> settings list in VS Code.</p>
                <h3>🔗 Function Call Labels</h3>
                <p>In the detail panel, <code>function-call</code> links display the actual function name (e.g. <code>helper()</code>). For C/C++, function-call links are only created between files connected via <code>#include</code> — no false positives.</p>
                <p><strong>A <code>.h</code> header is C or C++ according to its content</strong>, not its extension: a <code>class</code>/<code>namespace</code>/<code>template</code>, an access specifier, <code>std::</code>, a C++ standard header or an out-of-class <code>Foo::bar</code> definition marks it C++ (comments are stripped first, so documentation mentioning <code>class</code> does not count). Headers guarded by <code>#ifdef __cplusplus</code> + <code>extern "C"</code> stay C. Without this, the C grammar sees <em>none</em> of the classes a C++ repository declares in its headers.</p>
                <h3>🧭 Import Aliases</h3>
                <p>Aura resolves imports through your project configuration: <code>tsconfig.json</code>/<code>jsconfig.json</code> <strong>baseUrl + paths</strong> (including simple relative <code>extends</code>), static Vite/webpack <code>resolve.alias</code> entries, and Python <code>src/</code> layouts. Relative imports, extension/index probing, vendored suffix matches and basename fallbacks remain available. Aliased imports therefore create real edges instead of false orphan files, and the history worker uses the same resolver for consistent deltas.</p>
                <h3>🎯 Edge Confidence</h3>
                <p>Each edge carries a resolution confidence: <strong>1.0</strong> exact/relative/alias, <strong>0.9</strong> extension/index, <strong>0.8</strong> suffix, <strong>0.6</strong> basename, <strong>0.5</strong> ambiguous (several candidates). Function calls score <strong>0.8</strong> for a unique target and <strong>0.5</strong> when ambiguous; inheritance is <strong>0.9</strong>. Use the <strong>Edge confidence</strong> toolbar selector to hide weaker links, and read the badge next to each dependency in the detail panel. Old databases default to <strong>1.0</strong>.</p>
                <h3>🧩 Re-showing hidden files</h3>
                <p>A filter change never starts a live settle — that is what kept the settled layout from drifting every time you toggled a language or a folder. Two repair steps run instead, both invisible: files that come back (a re-enabled language, an orphan/dead-code/cycle toggle, leaving a query filter) are <strong>seeded next to their already-placed neighbours</strong>, at the graph's own spacing (0.6 × the median settled edge length, capped at 5 % of the scene), or — when they have no placed neighbour — <strong>grouped by folder</strong> at a depth of their own; and when a feed re-admits a <strong>significant batch</strong> (5 nodes or more), a short <strong>synchronous warmup</strong> (10 ticks + 1 per 20 nodes, capped at 30) rebalances everything, because seeding cannot rescue a file the filter left stranded far from its neighbours. Those ticks run inside the data digest, <strong>before the first paint</strong>: no animation, no tween — the graph simply reappears coherent. The trade-off is explicit: re-showing a type may rearrange the layout (warps and breadcrumbs still replay their stored pose). Nothing is persisted — re-opening the panel lays the graph out from scratch.</p>
                <p>The <strong>Spread</strong> slider works the same way: the new forces are settled by a <strong>20-tick synchronous warmup</strong> (debounced by 160 ms while you drag), so the graph jumps straight to its new spacing instead of drifting for a second — no tween, and the engine stays quiet afterwards.</p>
                <p>The <strong>camera</strong> keeps the pose it starts with: there is <strong>no automatic zoom-to-fit</strong> on load (it used to pull back 1.5 s after opening, and everybody zoomed straight back in). Press <kbd>F</kbd> / <strong>Recenter</strong>, or click the background, when you actually want the whole graph framed.</p>
                <h3>⚡ Instant Startup</h3>
                <p>The graph is cached in a local SQLite database (<code>.aura/graph.db</code>). On next launch, the cached graph loads instantly. A fingerprint (<code>git HEAD</code> + settings + parser version + file size/mtime list) skips analysis entirely when nothing changed; otherwise only added/modified/deleted files are re-parsed and sent as a delta. File saves still trigger incremental O(1) updates.</p>
                <h3>📤 Export for AI</h3>
                <p>The <strong>📤 Export</strong> button opens a guided export: choose <strong>Markdown</strong> or <strong>JSON</strong>, pick the sections (modules, contracts, hotspots, cycles, dead code) and a token budget (2k / 4k / 8k / 16k / no limit). The export estimates tokens at ~4 chars/token and reports any truncation explicitly. Save it or copy it straight into a prompt.</p>
                <p>Aura also includes a built-in MCP server and the <strong>@aura</strong> chat participant for direct AI integration.</p>
                <p><strong>Every answer is anchored</strong> — as soon as a tool knows a line, the entry carries <code>file</code>, <code>line</code> <em>and</em> a ready-to-cite <code>anchor</code> (<code>"src/risk/risk-core.ts:142"</code>): <code>search_symbols</code>, <code>search_docs</code>, <code>find_dead_code</code>, <code>find_unused_functions</code>, <code>find_heritage</code>, <code>resolve_context</code> and <code>explain_file</code>. <code>find_dependencies</code> / <code>find_dependents</code> also return the direct <code>call_sites</code> (<code>from</code>, <code>to</code>, <code>line</code>, <code>anchor</code>) behind each edge, so the assistant opens the exact call instead of grepping for it.</p>
                <p><strong>Four tools cover the whole session</strong> (MCP and <code>@aura</code> alike). <code>build</code> answers “is the graph still in sync?” — analysis age, file/link counts, the commit analysed vs <code>HEAD</code>, a <code>stale</code> flag and its reason, so an agent never quotes outdated metrics. <code>explain_file</code> returns one aggregated briefing per file (metrics, risk with reasons, cycles, dead code, call sites, dependencies, heritage, co-change, community). <code>hotspots_in_changes</code> ranks the changed files by risk — working tree by default, branch vs merge base with <code>base</code> — with <code>+/-</code> counts and reasons. <code>list_repositories</code> declares the served root, database, analysis age and every <code>git worktree</code> with its branch. The MCP server also sends operating instructions on connect (call <code>build</code> first, prefer Aura over shell <code>git</code>, quote anchors, report staleness).</p>
                <p>Use <strong>Aura: Export Architecture Report</strong> from the Command Palette to generate a Markdown document with a Mermaid module graph, top dependencies, hotspots, cycles and dead exports. Documentation files are excluded by default. <strong>Aura: Export Architecture Report with AI Narrative</strong> adds a written explanation generated from that deterministic report by the selected VS Code model.</p>
                <p><strong>Aura: Export Metrics (CSV/JSON)</strong> exports one row per file with LOC, complexity, cognitive max, fan-in/out, churn, authors and risk score, ready for a spreadsheet or a dashboard.</p>
                <h3>📤 The graph, outside Aura</h3>
                <p>The graph view's <strong>📤 Export</strong> menu also hands the graph itself to other tools — and <strong>Aura: Export Graph (DOT / GraphML / Mermaid)</strong> does the same from the Command Palette.</p>
                <p><strong>Scope follows the entry point:</strong> the palette exports the <strong>whole graph</strong>; the view's menu exports <strong>what you see</strong>, active filters included — the filters on screen are the question, so the file answers it.</p>
                <p><strong>DOT</strong> (Graphviz) is the file you attach to a review: one <code>subgraph</code> per folder, node <strong>width from the file size</strong> in five bands, fill colour from the language, dashed edges for <code>doc-reference</code> and dotted ones for guessed relations. Its header comment carries the tip that matters — <code>unflatten -l 3 -c 5 aura-graph.dot | dot -Tsvg</code> — because a thin graph otherwise draws as a hairball.</p>
                <p><strong>GraphML</strong> is the file Gephi, yEd and NetworkX open: typed <code>&lt;key&gt;</code>s (<code>string</code>/<code>int</code>/<code>double</code>), synthetic ids <code>n0…</code> with the path in a <code>&lt;data&gt;</code>, and folders either as a <strong>group attribute</strong> (Gephi partitions, NetworkX without code) or as <strong>nested <code>&lt;graph&gt;</code></strong> elements.</p>
                <p><strong>Mermaid</strong> is the block you paste in a README — and the file it saves <strong>is</strong> a fenced Markdown document, because bare Mermaid source in a <code>.md</code> file is previewed as one endless line (Markdown joins consecutive lines into a paragraph). <code>graph LR</code>, one <code>subgraph</code> per folder, relation types on the edges, and <strong>two caps</strong>: <code>auraVisualizer.mermaidNodeLimit</code> (default 300) and <code>auraVisualizer.mermaidEdgeLimit</code> (default 500 — Mermaid itself refuses more than 500 edges, so a bigger file renders as nothing), <strong>0 = no limit</strong> for both. Files are kept by fan-in, relations by importance (inheritance and calls first, <code>&lt;script&gt;</code>/<code>global-use</code> last), and the header says what was left out. All four settings — the two caps, <code>auraVisualizer.graphClusters</code> (<code>first-level</code> / <code>full</code>) and <code>auraVisualizer.graphmlGroups</code> (<code>attribute</code> / <code>nested</code>) — are editable in <strong>⚙️ Settings → 📤 Graph export</strong>.</p>
                <p>Every export is <strong>deterministic</strong>: nodes sorted by path, edges by (source, target, type), clusters by name. Two exports of the same graph are byte-identical, so a diff stays readable and nothing spurious moves in your repository.</p>
                <h3>🔗 The call graph</h3>
                <p>Aura stored every resolved call site but only spoke about <strong>files</strong>. Five tools now answer at the <strong>function</strong> level — give them <code>fichier::nom</code>, <code>fichier:nom</code> or a bare name:</p>
                <p><strong><code>find_callers</code></strong> / <strong><code>find_callees</code></strong> group the call sites <strong>per caller</strong> with their lines and a confidence (<code>1.0</code> local · <code>0.8</code> unique cross-file · <code>0.5</code> ambiguous target) — grouping <em>is</em> the feature: <code>$</code> is called 1 756 times in this repository. <strong><code>symbol_impact</code></strong> walks the graph backwards with depth and the call path, so “directly affected” is separated from “reached indirectly”. <strong><code>trace_flow</code></strong> gives the shortest cycle-safe path between two symbols with the line of every step. <strong><code>find_entry_points</code></strong> lists <code>main</code>, <code>activate</code>/<code>deactivate</code>, the <code>package.json</code> main/bin, test files, then every symbol nothing calls.</p>
                <p><strong>The limits are part of the answer.</strong> The graph is <strong>static</strong> and records <strong>free functions plus <code>this.</code>/<code>self.</code> calls</strong> (in TS/JS, Python and C++) — a method called on an arbitrary object (<code>db.getCallSites()</code>) is not captured, so an empty result carries that note instead of a silent zero. Entry detection is a heuristic, and it says so: a framework callback has no static caller and shows up as a root, so the list is a set of <em>candidates</em>.</p>
                <h3>🔗 Edge Colors</h3>
                <table class="help-table">
                    <tr><td><span style="color:#4fc3f7">━━</span> <strong>include</strong></td><td>C <code>#include "file.h"</code></td></tr>
                    <tr><td><span style="color:#4fc3f755">━━</span> <strong>system-include</strong></td><td>C <code>#include &lt;stdlib.h&gt;</code></td></tr>
                    <tr><td><span style="color:#ffd54f">━━</span> <strong>import</strong></td><td>JS/TS <code>import</code></td></tr>
                    <tr><td><span style="color:#ffd54f88">━━</span> <strong>require</strong></td><td>CommonJS <code>require()</code></td></tr>
                    <tr><td><span style="color:#ffd54f66">━━</span> <strong>dynamic-import</strong></td><td><code>import()</code> expressions</td></tr>
                    <tr><td><span style="color:#81c784">━━</span> <strong>function-call</strong></td><td>Cross-file function calls</td></tr>
                    <tr><td><span style="color:#4dd0e1">━━</span> <strong>global-use</strong></td><td>Read of a <code>window.X</code> namespace defined in another file (<code>AuraSprites.ripple</code>, <code>window.AuraTimeline.state()</code>)</td></tr>
                    <tr><td><span style="color:#f06292">━━</span> <strong>extends</strong></td><td>Class / struct inheritance</td></tr>
                    <tr><td><span style="color:#ba68c8">━━</span> <strong>implements</strong></td><td>Interface / trait implementation</td></tr>
                    <tr><td><span style="color:#ff8a65">━━</span> <strong>script</strong></td><td>HTML <code>&lt;script src&gt;</code> / script path built with <code>join()</code> or <code>joinPath()</code></td></tr>
                    <tr><td><span style="color:#ce93d8">━━</span> <strong>stylesheet</strong></td><td>HTML <code>&lt;link rel="stylesheet"&gt;</code> / CSS <code>@import</code> / stylesheet path built with <code>join()</code></td></tr>
                    <tr><td><span style="color:#b0bec5">┈┈</span> <strong>doc-reference</strong></td><td>Symbol / filename mention inside a <code>.md</code> / <code>.txt</code> / <code>.rst</code> file</td></tr>
                    <tr><td><span style="color:#e879f9">━━</span> <strong>co-change</strong></td><td>Virtual temporal-coupling link (not a code dependency)</td></tr>
                </table>
                <p><strong>Script tags are dependencies too.</strong> The <code>script</code> edge records “loaded by”; the cyan <code>global-use</code> edge records “used by”. Files that expose a namespace (<code>window.AuraSprites = { … }</code>) and files that read it (<code>AuraSprites.ripple(…)</code>, or the guarded <code>window.AuraTimeline.state()</code>) are paired from the AST — comments and string literals never count — with confidence <strong>0.6</strong>, so they show up in fan-in, blast radius and cycles, and the <strong>Edge confidence</strong> slider hides them above 0.6 if the noise bothers you. Incremental saves keep the index current: a changed file re-registers its own namespaces and re-emits its own edges.</p>
                <p><strong>Clicking an edge</strong> frames both of its endpoints and draws a <strong>pink glow</strong> along it: the camera keeps the angle you are looking from and pulls back just enough for the pair to fit (bounding sphere + FOV, 20 % padding). The glow is a pair of additive shells that follow the link frame by frame — a <code>TubeGeometry</code> along the very Bézier three-forcegraph draws in <strong>curved</strong> mode (so it never cuts a straight chord), a cylinder in straight mode — so it works on any GPU, unlike the bloom pass which needs the <em>bloom</em> selected-node effect. Both files are multi-selected as well (aggregate stats in the detail panel); <code>auraVisualizer.edgeClickSelect</code> turns that selection off. The highlight clears on the next click. Edges are picked with a wider raycast tolerance than their 1–2 px width, so they are easy to hit.</p>
                <h3>📄 Documentation in the Graph</h3>
                <p>Markdown, plain-text and reStructuredText files (<code>.md</code>, <code>.markdown</code>, <code>.txt</code>, <code>.rst</code>) are first-class nodes. They are <strong>hidden by default</strong> — toggle the <strong>📄 Docs</strong> button in the toolbar to show them.</p>
                <p>Thin dotted <code>doc-reference</code> edges automatically link each doc file to the code files it mentions — detected from symbol names (functions, classes, methods, exports) and basenames like <code>extension.ts</code>. These edges do <em>not</em> count toward fan-in / fan-out, so hotspot metrics stay clean.</p>
                <p>Doc content is chunked by heading and indexed in a full-text search index. AI assistants can query it through the <code>search_docs</code> MCP tool.</p>
                </div>
            </div>
        </div>
    </div>

    <!-- Libraries: THREE must load before 3d-force-graph (it checks window.THREE) -->
    <script nonce="${nonce}">window.AURA_CONFIG = ${auraConfig};</script>
    <script nonce="${nonce}" src="${threeUri}"></script>
    <script nonce="${nonce}" src="${forceGraphUri}"></script>
    <!-- App Logic -->
    <script nonce="${nonce}" src="${configUri}"></script>
    <script nonce="${nonce}" src="${cochangeCoreUri}"></script>
    <script nonce="${nonce}" src="${trendCoreUri}"></script>
    <script nonce="${nonce}" src="${trendUiUri}"></script>
    <script nonce="${nonce}" src="${queryUri}"></script>
    <script nonce="${nonce}" src="${statusUri}"></script>
    <script nonce="${nonce}" src="${structureUri}"></script>
    <script nonce="${nonce}" src="${riskUri}"></script>
    <script nonce="${nonce}" src="${archCoreUri}"></script>
    <script nonce="${nonce}" src="${deadCodeCoreUri}"></script>
    <script nonce="${nonce}" src="${breadcrumbCoreUri}"></script>
    <script nonce="${nonce}" src="${shallowCoreUri}"></script>
    <script nonce="${nonce}" src="${flightCoreUri}"></script>
    <script nonce="${nonce}" src="${flightUri}"></script>
    <script nonce="${nonce}" src="${flowUri}"></script>
    <script nonce="${nonce}" src="${viewsUri}"></script>
    <script nonce="${nonce}" src="${warpsUri}"></script>
    <script nonce="${nonce}" src="${timelineUri}"></script>
    <script nonce="${nonce}" src="${riskMapUri}"></script>
    <script nonce="${nonce}" src="${archPanelUri}"></script>
    <script nonce="${nonce}" src="${deadCodeEditorUri}"></script>
    <script nonce="${nonce}" src="${detailUri}"></script>
    <script nonce="${nonce}" src="${queryUiUri}"></script>
    <script nonce="${nonce}" src="${exportUri}"></script>
    <script nonce="${nonce}" src="${exportMenuUri}"></script>
    <script nonce="${nonce}" src="${spritesUri}"></script>
    <script nonce="${nonce}" src="${seedCoreUri}"></script>
    <script nonce="${nonce}" src="${cityCoreUri}"></script>
    <script nonce="${nonce}" src="${cityMinimapUri}"></script>
    <script nonce="${nonce}" src="${cityUri}"></script>
    <script nonce="${nonce}" src="${panelsUri}"></script>
    <script nonce="${nonce}" src="${breadcrumbsUri}"></script>
    <script nonce="${nonce}" src="${appUri}"></script>
</body>
</html>`;
    }
}

function getNonce(): string {
    const array = new Uint8Array(16);
    require('crypto').randomFillSync(array);
    return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}
