/**
 * views.js — Tab view renderers: Metrics, Treemap, Chord, Timeline Chart, DSM, Table.
 *
 * Extracted from app.js (refactor/app-split). Reads live app state through hooks
 * injected by app.js in setupTabs() — see AuraViews.init(). The setup functions
 * wire the in-view controls (dropdowns, sort headers, resize handlers) and call
 * the renderers directly.
 */
(function() {
    'use strict';

    var hooks = {};

    // Mirrors of app state, refreshed by syncCtx() at the entry of every render —
    // the hook getters return live values, so the mirrors never go stale.
    var graphData = null;
    var timelineCommits = [];
    var timelineDeltas = {};
    var fileTrends = {};
    var timelineScannedCount = 0;
    var communityMap = {};
    var communityNames = {};
    var selectedNode = null;
    var activeTab = 'graph';
    var cochangeResult = { pairs: [], windowDays: 365, commitsConsidered: 0, totalCommitsInWindow: 0, maxJaccard: 0 };
    var cochangeOptions = { windowDays: 365, minScore: 0.2 };
    var couplingSort = { col: 'jaccard', dir: 'desc' };

    var $ = function(sel) { return document.querySelector(sel); };
    var tooltip = document.getElementById('tooltip');

    /**
     * Placement of a `fixed` bubble that follows the cursor. Near an edge the
     * raw `(clientX + 12, clientY + 12)` leaves the panel — and the edge is
     * where the newest cells, commits and ribbons live. Flip to the other side
     * of the pointer when that keeps the bubble whole, then clamp on both axes.
     *
     * This lives here, not in a script of its own: a separately loaded helper
     * could be missing while these files were already the new ones (a webview
     * reloaded without the extension host), and every bubble would then stay
     * unpositioned — i.e. invisible. `views.js` loads before `app.js`, which
     * consumes it through the same name.
     */
    function placeCursorTooltip(el, x, y) {
        if (!el) return;
        var PAD = 8, GAP = 14;
        var w = el.offsetWidth || 0;
        var h = el.offsetHeight || 0;
        var left = x + GAP;
        var top = y + GAP;
        if (left + w > window.innerWidth - PAD) left = x - w - GAP;
        if (top + h > window.innerHeight - PAD) top = y - h - GAP;
        left = Math.max(PAD, Math.min(left, window.innerWidth - w - PAD));
        top = Math.max(PAD, Math.min(top, window.innerHeight - h - PAD));
        el.style.left = Math.round(left) + 'px';
        el.style.top = Math.round(top) + 'px';
    }
    window.AuraHoverTip = { place: placeCursorTooltip };

    function syncCtx() {
        if (!hooks.getGraphData) return;
        graphData = hooks.getGraphData();
        timelineCommits = hooks.getTimelineCommits();
        timelineDeltas = hooks.getTimelineDeltas();
        fileTrends = window.AuraTrendUI ? AuraTrendUI.getTrends() : {};
        timelineScannedCount = hooks.getTimelineScannedCount();
        communityMap = hooks.getCommunityMap();
        communityNames = hooks.getCommunityNames();
        selectedNode = hooks.getSelectedNode();
        activeTab = hooks.getActiveTab();
        cochangeResult = hooks.getCochangeResult ? hooks.getCochangeResult() : cochangeResult;
        cochangeOptions = hooks.getCochangeOptions ? hooks.getCochangeOptions() : cochangeOptions;
    }

    // ============================================================
    // File interactions — one model for every view that lists files
    // ============================================================
    // A left click selects; a right click opens the three destinations. Opening
    // the editor on a plain click made these lists impossible to browse: every
    // attempt to read a row threw you out of the view and into the editor.
    // Treemap, Matrix, Metrics, Table, Risk and Co-change all go through here.

    /** Drop the selection marks inside one view container. */
    function clearViewSelection(scope) {
        if (!scope || !scope.querySelectorAll) return;
        var marked = scope.querySelectorAll('.view-selected');
        for (var i = 0; i < marked.length; i++) marked[i].classList.remove('view-selected');
    }

    /** Select a file in the current view and hand it to the app (panel + graph). */
    function selectFileInView(el, id, scope) {
        if (!id) return false;
        clearViewSelection(scope);
        if (el && el.classList) el.classList.add('view-selected');
        var node = hooks.findNode ? hooks.findNode(id) : null;
        if (node && hooks.setSelectedNode) hooks.setSelectedNode(node);
        return true;
    }

    /** Right click on a file: the shared three-entry menu, at the cursor. */
    function openFileMenu(event, id) {
        if (!event || !id) return false;
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();
        if (!window.AuraOpenIn || typeof window.AuraOpenIn.openAt !== 'function') return false;
        var entries = window.AuraOpenIn.fileEntries(id, {
            openSource: function (fileId) {
                hooks.postMessage({ type: 'openFile', payload: { path: fileId } });
            },
            selectIn: openIn,
        });
        return window.AuraOpenIn.openAt(event.clientX, event.clientY, entries, 'file-context-menu');
    }

    // ============================================================
    // Temporal Coupling View
    // ============================================================
    function compareCoupling(left, right) {
        var direction = couplingSort.dir === 'asc' ? 1 : -1;
        if (couplingSort.col === 'pair') {
            return direction * (left.a + ' ↔ ' + left.b).localeCompare(right.a + ' ↔ ' + right.b);
        }
        var av = left[couplingSort.col];
        var bv = right[couplingSort.col];
        if (typeof av === 'number' && typeof bv === 'number') {
            return direction * (av - bv) || left.a.localeCompare(right.a) || left.b.localeCompare(right.b);
        }
        return direction * String(av).localeCompare(String(bv));
    }

    function updateCouplingSortIndicators() {
        var headers = document.querySelectorAll('#coupling-view th[data-col]');
        for (var i = 0; i < headers.length; i++) {
            var header = headers[i];
            var active = header.dataset.col === couplingSort.col;
            header.classList.toggle('sorted', active);
            if (active) header.dataset.sortDir = couplingSort.dir;
            else header.removeAttribute('data-sort-dir');
        }
    }

    function renderCoupling() {
        syncCtx();
        var body = $('#coupling-body');
        var summary = $('#coupling-summary');
        if (!body) return;

        var windowSelect = $('#coupling-window');
        var minSelect = $('#coupling-min');
        if (windowSelect) windowSelect.value = String(cochangeOptions.windowDays || 365);
        if (minSelect) minSelect.value = String(cochangeOptions.minScore != null ? cochangeOptions.minScore : 0.2);

        var pairs = cochangeResult && cochangeResult.pairs ? cochangeResult.pairs.slice() : [];
        var qset = activeQuerySet();
        if (qset) {
            // A pair survives only when *both* ends are in the query.
            pairs = pairs.filter(function (p) { return qset.has(p.a) && qset.has(p.b); });
        }
        pairs.sort(compareCoupling);
        updateCouplingSortIndicators();
        if (summary) {
            if (pairs.length === 0) {
                summary.textContent = timelineCommits.length === 0
                    ? 'No git history yet — run Time Travel (⏱️) to load commits.'
                    : 'No implicit coupling detected in this window. Lower the minimum score or widen the window.';
            } else {
                summary.textContent = pairs.length + ' implicit pairs · ' +
                    (cochangeResult.commitsConsidered || 0) + ' multi-file commits · window ' +
                    (cochangeResult.windowDays || cochangeOptions.windowDays) + ' days · min Jaccard ' +
                    cochangeOptions.minScore;
            }
        }

        if (pairs.length === 0) {
            body.innerHTML = '<tr><td colspan="6" class="coupling-empty">No pairs to display.</td></tr>';
            return;
        }

        var html = '';
        for (var i = 0; i < pairs.length && i < 200; i++) {
            var pair = pairs[i];
            html += '<tr>' +
                '<td><span class="coupling-file" data-node-id="' + escapeHtml(pair.a) + '">' + escapeHtml(pair.a) + '</span>' +
                ' ↔ ' +
                '<span class="coupling-file" data-node-id="' + escapeHtml(pair.b) + '">' + escapeHtml(pair.b) + '</span></td>' +
                '<td class="num">' + pair.cochanges + '</td>' +
                '<td class="num"><span class="coupling-score">' + pair.jaccard.toFixed(3) + '</span></td>' +
                '<td class="num">' + (pair.support * 100).toFixed(1) + '%</td>' +
                '<td class="num">' + pair.aCommits + '</td>' +
                '<td class="num">' + pair.bCommits + '</td>' +
                '</tr>';
        }
        body.innerHTML = html;
        renderStatus('coupling', queriedNodes().length, pairs.length ? pairs.length + ' implicit pairs' : '');
    }

    function setupCoupling() {
        var windowSelect = $('#coupling-window');
        var minSelect = $('#coupling-min');
        var showBtn = $('#coupling-show-graph');
        var body = $('#coupling-body');
        var headers = document.querySelectorAll('#coupling-view th[data-col]');
        for (var h = 0; h < headers.length; h++) {
            headers[h].addEventListener('click', function() {
                var col = this.dataset.col;
                if (couplingSort.col === col) {
                    couplingSort.dir = couplingSort.dir === 'desc' ? 'asc' : 'desc';
                } else {
                    couplingSort.col = col;
                    couplingSort.dir = col === 'pair' ? 'asc' : 'desc';
                }
                renderCoupling();
            });
        }
        if (windowSelect) {
            windowSelect.addEventListener('change', function() {
                if (hooks.setCochangeOptions) hooks.setCochangeOptions({ windowDays: parseFloat(this.value) });
            });
        }
        if (minSelect) {
            minSelect.addEventListener('change', function() {
                if (hooks.setCochangeOptions) hooks.setCochangeOptions({ minScore: parseFloat(this.value) });
            });
        }
        if (showBtn) {
            showBtn.addEventListener('click', function() {
                if (hooks.showCochangeOnGraph) hooks.showCochangeOnGraph();
            });
        }
        if (body) {
            // Click selects the file of the pair (it used to jump to the graph,
            // which made the table impossible to read past the first row).
            body.addEventListener('click', function(e) {
                var target = e.target && e.target.closest ? e.target.closest('.coupling-file') : null;
                if (!target) return;
                var row = target.closest('tr');
                clearViewSelection(body);
                if (row) row.classList.add('view-selected');
                target.classList.add('view-selected');
                var node = hooks.findNode ? hooks.findNode(target.dataset.nodeId) : null;
                if (node && hooks.setSelectedNode) hooks.setSelectedNode(node);
            });
            body.addEventListener('contextmenu', function(e) {
                var target = e.target && e.target.closest ? e.target.closest('.coupling-file') : null;
                if (target) openFileMenu(e, target.dataset.nodeId);
            });
        }
    }

    // ============================================================
    // Metrics View
    // ============================================================
    function renderMetrics() {
        syncCtx();
        // The tab carries a toolbar now, so the dashboard draws into its own
        // child — rendering into #metrics-view would wipe the bar.
        var container = $('#metrics-body') || $('#metrics-view');
        if (!container || !graphData) return;

        var nodes = queriedNodes();
        var links = graphData.links || [];

        // Aggregate stats
        var totalFiles = nodes.length;
        var totalLoc = 0;
        var totalComplexity = 0;
        var maxComplexity = 0;
        var maxComplexityFile = '';
        var maxFanIn = 0;
        var maxFanInFile = '';
        var maxFanOut = 0;
        var maxFanOutFile = '';
        var maxLoc = 0;
        var maxLocFile = '';
        var langCounts = {};
        var langLoc = {};
        var folderCounts = {};
        var folderLoc = {};

        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            var loc = n.linesOfCode || 0;
            var cx = n.complexity || 0;
            totalLoc += loc;
            totalComplexity += cx;
            if (cx > maxComplexity) { maxComplexity = cx; maxComplexityFile = n.id; }
            if ((n.fanIn || 0) > maxFanIn) { maxFanIn = n.fanIn; maxFanInFile = n.id; }
            if ((n.fanOut || 0) > maxFanOut) { maxFanOut = n.fanOut; maxFanOutFile = n.id; }
            if (loc > maxLoc) { maxLoc = loc; maxLocFile = n.id; }
            var lang = n.language || 'unknown';
            langCounts[lang] = (langCounts[lang] || 0) + 1;
            langLoc[lang] = (langLoc[lang] || 0) + loc;
            var folder = n.group || '/';
            folderCounts[folder] = (folderCounts[folder] || 0) + 1;
            folderLoc[folder] = (folderLoc[folder] || 0) + loc;
        }

        var avgComplexity = totalFiles > 0 ? (totalComplexity / totalFiles).toFixed(1) : 0;

        // Build HTML
        var html = '';

        // Summary cards
        html += '<div class="metrics-grid">';
        html += metricCard('Files', totalFiles, '');
        html += metricCard('Total LOC', totalLoc.toLocaleString(), maxLocFile ? 'Max: ' + shortName(maxLocFile) + ' (' + maxLoc + ')' : '');
        html += metricCard('Links', links.length, '');
        html += metricCard('Avg Complexity', avgComplexity, maxComplexityFile ? 'Max: ' + shortName(maxComplexityFile) + ' (' + maxComplexity + ')' : '');
        html += metricCard('Max Fan-in', maxFanIn, maxFanInFile ? shortName(maxFanInFile) : '');
        html += metricCard('Max Fan-out', maxFanOut, maxFanOutFile ? shortName(maxFanOutFile) : '');
        html += '</div>';

        // LOC by language
        html += '<div class="metrics-section"><h3>Lines of Code by Language</h3>';
        html += buildBarChart(langLoc, LANGUAGE_COLORS, maxLoc);
        html += '</div>';

        // Files by language
        html += '<div class="metrics-section"><h3>Files by Language</h3>';
        html += buildBarChart(langCounts, LANGUAGE_COLORS, totalFiles);
        html += '</div>';

        // Top 10 largest files
        var sorted = nodes.slice().sort(function(a, b) { return (b.linesOfCode || 0) - (a.linesOfCode || 0); });
        html += '<div class="metrics-section"><h3>Top 10 Largest Files</h3>';
        html += buildFileBarChart(sorted.slice(0, 10), 'linesOfCode', maxLoc);
        html += '</div>';

        // Top 10 most complex files
        var sortedCx = nodes.slice().sort(function(a, b) { return (b.complexity || 0) - (a.complexity || 0); });
        html += '<div class="metrics-section"><h3>Top 10 Most Complex Files</h3>';
        html += buildFileBarChart(sortedCx.slice(0, 10), 'complexity', maxComplexity);
        html += '</div>';

        // Top 10 highest fan-in
        var sortedFi = nodes.slice().sort(function(a, b) { return (b.fanIn || 0) - (a.fanIn || 0); });
        html += '<div class="metrics-section"><h3>Top 10 Highest Fan-in (Most Depended On)</h3>';
        html += buildFileBarChart(sortedFi.slice(0, 10), 'fanIn', maxFanIn);
        html += '</div>';

        // LOC by folder (top 15)
        var folderEntries = Object.keys(folderLoc).map(function(k) { return { key: k, value: folderLoc[k] }; });
        folderEntries.sort(function(a, b) { return b.value - a.value; });
        var folderObj = {};
        var folderMax = 0;
        for (var i = 0; i < Math.min(folderEntries.length, 15); i++) {
            folderObj[folderEntries[i].key] = folderEntries[i].value;
            if (folderEntries[i].value > folderMax) folderMax = folderEntries[i].value;
        }
        html += '<div class="metrics-section"><h3>LOC by Folder (Top 15)</h3>';
        html += buildBarChart(folderObj, {}, folderMax);
        html += '</div>';

        container.innerHTML = html;

        // The top-file bars are file rows like any other: click selects, right
        // click offers Source / 3D Graph / City. Re-assigned on every render
        // (idempotent) — never addEventListener on a container that outlives it.
        container.onclick = function(e) {
            var row = e.target.closest ? e.target.closest('.metrics-bar-row[data-node-id]') : null;
            if (row) selectFileInView(row, row.dataset.nodeId, container);
        };
        container.oncontextmenu = function(e) {
            var row = e.target.closest ? e.target.closest('.metrics-bar-row[data-node-id]') : null;
            if (!row) return;
            selectFileInView(row, row.dataset.nodeId, container);
            openFileMenu(e, row.dataset.nodeId);
        };
        renderStatus('metrics', totalFiles);
    }

    function metricCard(title, value, sub) {
        return '<div class="metric-card">' +
            '<div class="metric-card-title">' + title + '</div>' +
            '<div class="metric-card-value">' + value + '</div>' +
            (sub ? '<div class="metric-card-sub">' + sub + '</div>' : '') +
            '</div>';
    }

    function shortName(id) {
        if (!id) return '';
        var parts = id.split('/');
        return parts[parts.length - 1];
    }

    function buildBarChart(dataObj, colorMap, maxVal) {
        var html = '<div class="metrics-bar-chart">';
        var keys = Object.keys(dataObj).sort(function(a, b) { return dataObj[b] - dataObj[a]; });
        for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            var v = dataObj[k];
            var pct = maxVal > 0 ? (v / maxVal * 100) : 0;
            var color = colorMap[k] || 'var(--aura-accent)';
            html += '<div class="metrics-bar-row">' +
                '<span class="metrics-bar-label">' + escapeHtml(k) + '</span>' +
                '<div class="metrics-bar-track"><div class="metrics-bar-fill" style="width:' + pct + '%;background:' + color + '"></div></div>' +
                '<span class="metrics-bar-value">' + v.toLocaleString() + '</span>' +
                '</div>';
        }
        html += '</div>';
        return html;
    }

    function buildFileBarChart(fileNodes, metric, maxVal) {
        var html = '<div class="metrics-bar-chart">';
        for (var i = 0; i < fileNodes.length; i++) {
            var n = fileNodes[i];
            var v = n[metric] || 0;
            var pct = maxVal > 0 ? (v / maxVal * 100) : 0;
            var color = LANGUAGE_COLORS[n.language] || 'var(--aura-accent)';
            html += '<div class="metrics-bar-row" data-node-id="' + escapeHtml(n.id) + '">' +
                '<span class="metrics-bar-label" title="' + escapeHtml(n.id) + '">' + escapeHtml(shortName(n.id)) + '</span>' +
                '<div class="metrics-bar-track"><div class="metrics-bar-fill" style="width:' + pct + '%;background:' + color + '"></div></div>' +
                '<span class="metrics-bar-value">' + v.toLocaleString() + '</span>' +
                '</div>';
        }
        html += '</div>';
        return html;
    }

    function escapeHtml(str) {
        return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    // ============================================================
    // Treemap View
    // ============================================================
    var treemapZoomPath = ''; // '' = root
    var treemapSizeMetric = 'linesOfCode';
    var treemapColorMetric = 'complexity';
    var treemapTooltipEl = null;
    var treemapRenderedW = 0;
    var treemapRenderedH = 0;

    function setupTreemap() {
        var sizeSelect = $('#treemap-size-metric');
        var colorSelect = $('#treemap-color-metric');
        if (sizeSelect) sizeSelect.addEventListener('change', function() {
            treemapSizeMetric = this.value;
            treemapRenderedW = 0; treemapRenderedH = 0; // force full re-render
            renderTreemap();
        });
        if (colorSelect) colorSelect.addEventListener('change', function() {
            treemapColorMetric = this.value;
            treemapRenderedW = 0; treemapRenderedH = 0;
            renderTreemap();
        });

        // Re-render on resize only if container grew
        var resizeTimer = null;
        window.addEventListener('resize', function() {
            if (activeTab === 'treemap') {
                clearTimeout(resizeTimer);
                resizeTimer = setTimeout(function() {
                    var container = $('#treemap-container');
                    if (!container) return;
                    var rect = container.getBoundingClientRect();
                    // Only re-render if viewport grew beyond current treemap
                    if (rect.width > treemapRenderedW || rect.height > treemapRenderedH) {
                        renderTreemap();
                    }
                }, 150);
            }
        });
    }

    /**
     * Build a nested tree from flat graph nodes.
     * Each node: { name, path, children[], files[], value }
     */
    function buildTreemapHierarchy(nodes, sizeMetric) {
        var root = { name: 'root', path: '', children: {}, files: [], value: 0 };

        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            var val = n[sizeMetric] || 1;
            var parts = n.id.split('/');
            var current = root;

            // Walk directory path
            for (var p = 0; p < parts.length - 1; p++) {
                var dirName = parts[p];
                if (!current.children[dirName]) {
                    var dirPath = parts.slice(0, p + 1).join('/');
                    current.children[dirName] = { name: dirName, path: dirPath, children: {}, files: [], value: 0 };
                }
                current = current.children[dirName];
            }
            current.files.push({ node: n, name: parts[parts.length - 1], value: val });
            current.value += val;
        }

        // Propagate values up and convert children objects to arrays
        function finalize(dir) {
            var childArray = [];
            var keys = Object.keys(dir.children);
            for (var k = 0; k < keys.length; k++) {
                var child = dir.children[keys[k]];
                finalize(child);
                dir.value += child.value;
                childArray.push(child);
            }
            dir.childrenArr = childArray;
        }
        finalize(root);
        return root;
    }

    /**
     * Get a subtree at a given path (for zoom)
     */
    function getSubtree(root, zoomPath) {
        if (!zoomPath) return root;
        var parts = zoomPath.split('/');
        var current = root;
        for (var i = 0; i < parts.length; i++) {
            if (current.children[parts[i]]) {
                current = current.children[parts[i]];
            } else {
                return root;
            }
        }
        return current;
    }

    /**
     * Count total leaf files in a subtree.
     */
    function countLeaves(dir) {
        var count = dir.files.length;
        for (var i = 0; i < dir.childrenArr.length; i++) {
            count += countLeaves(dir.childrenArr[i]);
        }
        return count;
    }

    /**
     * Squarified treemap layout.
     * Assigns x, y, w, h to each item in the items array.
     */
    function squarify(items, x, y, w, h) {
        if (items.length === 0 || w <= 0 || h <= 0) return;

        var totalValue = 0;
        for (var i = 0; i < items.length; i++) totalValue += items[i].value;
        if (totalValue <= 0) return;

        // Sort descending by value
        items.sort(function(a, b) { return b.value - a.value; });

        layoutStrip(items, 0, x, y, w, h, totalValue);
    }

    function layoutStrip(items, start, x, y, w, h, totalValue) {
        if (start >= items.length) return;
        if (items.length - start === 1) {
            items[start].x = x;
            items[start].y = y;
            items[start].w = w;
            items[start].h = h;
            return;
        }

        var vertical = h <= w;
        var mainSize = vertical ? w : h;
        var otherSize = vertical ? h : w;

        var strip = [];
        var stripValue = 0;
        var bestAspect = Infinity;

        for (var i = start; i < items.length; i++) {
            strip.push(items[i]);
            stripValue += items[i].value;

            var stripFraction = stripValue / totalValue;
            var stripMainSize = mainSize * stripFraction;

            // Compute worst aspect ratio in this strip
            var worstAspect = 0;
            for (var j = 0; j < strip.length; j++) {
                var itemFraction = strip[j].value / stripValue;
                var itemOther = otherSize * itemFraction;
                var aspect = stripMainSize > itemOther
                    ? stripMainSize / itemOther
                    : itemOther / stripMainSize;
                if (aspect > worstAspect) worstAspect = aspect;
            }

            if (worstAspect > bestAspect && strip.length > 1) {
                // Undo last add — previous strip was better
                strip.pop();
                stripValue -= items[i].value;
                break;
            }
            bestAspect = worstAspect;
        }

        // Lay out the strip
        var stripFraction = stripValue / totalValue;
        var stripMainSize = mainSize * stripFraction;
        var offset = 0;

        for (var j = 0; j < strip.length; j++) {
            var itemFraction = strip[j].value / stripValue;
            var itemOtherSize = otherSize * itemFraction;

            if (vertical) {
                strip[j].x = x;
                strip[j].y = y + offset;
                strip[j].w = stripMainSize;
                strip[j].h = itemOtherSize;
            } else {
                strip[j].x = x + offset;
                strip[j].y = y;
                strip[j].w = itemOtherSize;
                strip[j].h = stripMainSize;
            }
            offset += itemOtherSize;
        }

        // Recurse for remaining items
        var remaining = items.length - start - strip.length;
        if (remaining > 0) {
            var newTotal = totalValue - stripValue;
            if (vertical) {
                layoutStrip(items, start + strip.length, x + stripMainSize, y, w - stripMainSize, h, newTotal);
            } else {
                layoutStrip(items, start + strip.length, x, y + stripMainSize, w, h - stripMainSize, newTotal);
            }
        }
    }

    /**
     * Get color for a treemap cell based on the selected color metric.
     */
    function getTreemapColor(node, colorMetric, metricRange) {
        if (colorMetric === 'language') {
            return LANGUAGE_COLORS[node.language] || '#888';
        }
        var val = node[colorMetric] || 0;
        var min = metricRange.min || 0;
        var max = metricRange.max || 1;
        var t = max > min ? (val - min) / (max - min) : 0;
        t = Math.max(0, Math.min(1, t));
        // Muted blue-teal → amber → red-orange
        var r, g, b;
        if (t < 0.5) {
            var s = t * 2;
            r = Math.round(40 + s * 140);
            g = Math.round(120 + s * 20);
            b = Math.round(140 - s * 80);
        } else {
            var s = (t - 0.5) * 2;
            r = Math.round(180 + s * 60);
            g = Math.round(140 - s * 90);
            b = Math.round(60 - s * 30);
        }
        return 'rgb(' + r + ',' + g + ',' + b + ')';
    }

    function renderTreemap() {
        syncCtx();
        var container = $('#treemap-container');
        if (!container || !graphData) return;

        // Defer to next frame so the tab-content is visible and has dimensions
        requestAnimationFrame(function() { renderTreemapInner(container); });
    }

    function renderTreemapInner(container) {
        var nodes = queriedNodes();
        if (nodes.length === 0) {
            container.innerHTML = '<div style="padding:24px;opacity:0.5">No data to display</div>';
            return;
        }

        // Compute color range
        var metricRange = { min: Infinity, max: -Infinity };
        if (treemapColorMetric !== 'language') {
            for (var i = 0; i < nodes.length; i++) {
                var v = nodes[i][treemapColorMetric] || 0;
                if (v < metricRange.min) metricRange.min = v;
                if (v > metricRange.max) metricRange.max = v;
            }
        }

        var hierarchy = buildTreemapHierarchy(nodes, treemapSizeMetric);
        var subtree = getSubtree(hierarchy, treemapZoomPath);

        // Build flat items for layout: dirs + files at this level
        var items = [];
        for (var i = 0; i < subtree.childrenArr.length; i++) {
            var dir = subtree.childrenArr[i];
            items.push({ value: dir.value, isDir: true, dir: dir, name: dir.name });
        }
        for (var i = 0; i < subtree.files.length; i++) {
            var f = subtree.files[i];
            items.push({ value: f.value, isDir: false, file: f, name: f.name, node: f.node });
        }

        if (items.length === 0) {
            container.innerHTML = '<div style="padding:24px;opacity:0.5">Empty directory</div>';
            return;
        }

        var rect = container.getBoundingClientRect();
        var viewW = Math.floor(rect.width) || 800;
        var viewH = Math.floor(rect.height) || 600;

        // Compute minimum useful size: ~50px per leaf item in each dimension
        var leafCount = countLeaves(subtree);
        var minSide = Math.ceil(Math.sqrt(leafCount)) * 50;
        var W = Math.max(viewW, minSide);
        var H = Math.max(viewH, minSide);

        treemapRenderedW = W;
        treemapRenderedH = H;

        squarify(items, 0, 0, W, H);

        // Render inside a sized wrapper so the parent can scroll if needed
        var html = '<div style="position:relative;width:' + W + 'px;height:' + H + 'px">';
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (!item.w || !item.h || item.w < 1 || item.h < 1) continue;
            var cx = Math.floor(item.x);
            var cy = Math.floor(item.y);
            var cw = Math.min(Math.floor(item.w), W - cx);
            var ch = Math.min(Math.floor(item.h), H - cy);
            if (cw < 1 || ch < 1) continue;

            if (item.isDir) {
                var dirColor = 'rgba(255,255,255,0.03)';
                html += '<div class="treemap-cell treemap-dir" data-dir-path="' + escapeHtml(item.dir.path) + '" ' +
                    'style="left:' + cx + 'px;top:' + cy + 'px;width:' + cw + 'px;height:' + ch + 'px;background:' + dirColor + '">' +
                    '<span class="treemap-cell-label">📁 ' + escapeHtml(item.name) + '</span>';

                // Recursively render children inside
                if (cw > 30 && ch > 30) {
                    var headerH = 22;
                    var innerItems = [];
                    for (var ci = 0; ci < item.dir.childrenArr.length; ci++) {
                        var cd = item.dir.childrenArr[ci];
                        innerItems.push({ value: cd.value, isDir: true, dir: cd, name: cd.name });
                    }
                    for (var fi = 0; fi < item.dir.files.length; fi++) {
                        var ff = item.dir.files[fi];
                        innerItems.push({ value: ff.value, isDir: false, file: ff, name: ff.name, node: ff.node });
                    }
                    var innerW = cw - 4;
                    var innerH = ch - headerH - 4;
                    if (innerItems.length > 0 && innerW > 10 && innerH > 10) {
                        squarify(innerItems, 0, 0, innerW, innerH);
                        html += renderTreemapCells(innerItems, 0, headerH, metricRange, cw, ch);
                    }
                }
                html += '</div>';
            } else {
                var color = getTreemapColor(item.node, treemapColorMetric, metricRange);
                html += '<div class="treemap-cell treemap-file" data-node-id="' + escapeHtml(item.node.id) + '" ' +
                    'style="left:' + cx + 'px;top:' + cy + 'px;width:' + cw + 'px;height:' + ch + 'px;background:' + color + '">';
                if (cw > 40 && ch > 16) {
                    html += '<span class="treemap-cell-label">' + escapeHtml(item.name) + '</span>';
                }
                if (cw > 50 && ch > 30) {
                    html += '<span class="treemap-cell-value">' + (item.node[treemapSizeMetric] || 0).toLocaleString() + '</span>';
                }
                html += '</div>';
            }
        }
        html += '</div>';

        // Breadcrumb
        updateTreemapBreadcrumb();

        container.innerHTML = html;

        // Tooltip
        if (!treemapTooltipEl) {
            treemapTooltipEl = document.createElement('div');
            treemapTooltipEl.className = 'treemap-tooltip';
            document.body.appendChild(treemapTooltipEl);
        }

        // Event delegation
        container.onmousemove = function(e) {
            var cell = e.target.closest('.treemap-file');
            if (cell) {
                var nodeId = cell.dataset.nodeId;
                var n = hooks.findNode(nodeId);
                if (n) {
                    treemapTooltipEl.innerHTML =
                        '<div class="treemap-tooltip-title">' + escapeHtml(n.id) + '</div>' +
                        '<div class="treemap-tooltip-meta">' +
                        'LOC: ' + (n.linesOfCode || 0).toLocaleString() + '<br>' +
                        'Complexity: ' + (n.complexity || 0) + '<br>' +
                        'Fan-in: ' + (n.fanIn || 0) + ' · Fan-out: ' + (n.fanOut || 0) + '<br>' +
                        'Language: ' + (n.language || '—') +
                        '</div>';
                    treemapTooltipEl.classList.add('visible');
                    // Measured after `visible` and after the text, so the width
                    // is the real one.
                    placeCursorTooltip(treemapTooltipEl, e.clientX, e.clientY);
                }
            } else {
                treemapTooltipEl.classList.remove('visible');
            }
        };
        container.onmouseleave = function() {
            if (treemapTooltipEl) treemapTooltipEl.classList.remove('visible');
        };

        container.onclick = function(e) {
            var dirCell = e.target.closest('.treemap-dir');
            var fileCell = e.target.closest('.treemap-file');
            if (fileCell) {
                // Select only — the editor is on the right-click menu now.
                selectFileInView(fileCell, fileCell.dataset.nodeId, container);
            } else if (dirCell && !dirCell.parentElement.closest('.treemap-dir')) {
                // Only zoom on top-level dir clicks (not nested)
                var dirPath = dirCell.dataset.dirPath;
                if (dirPath) {
                    treemapZoomPath = dirPath;
                    treemapRenderedW = 0; treemapRenderedH = 0;
                    renderTreemap();
                }
            }
        };
        container.oncontextmenu = function(e) {
            var fileCell = e.target.closest('.treemap-file');
            if (!fileCell) return;
            selectFileInView(fileCell, fileCell.dataset.nodeId, container);
            openFileMenu(e, fileCell.dataset.nodeId);
        };
        renderStatus('treemap', nodes.length);
    }

    function renderTreemapCells(items, offsetX, offsetY, metricRange, parentW, parentH) {
        var html = '';
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (!item.w || !item.h || item.w < 1 || item.h < 1) continue;
            var x = Math.floor(item.x + offsetX);
            var y = Math.floor(item.y + offsetY);
            var cw = Math.min(Math.floor(item.w), parentW - x);
            var ch = Math.min(Math.floor(item.h), parentH - y);
            if (cw < 1 || ch < 1) continue;

            if (item.isDir) {
                html += '<div class="treemap-cell treemap-dir" data-dir-path="' + escapeHtml(item.dir.path) + '" ' +
                    'style="left:' + x + 'px;top:' + y + 'px;width:' + cw + 'px;height:' + ch + 'px">' +
                    '<span class="treemap-cell-label">📁 ' + escapeHtml(item.name) + '</span>';
                if (cw > 30 && ch > 30) {
                    var headerH = 22;
                    var innerItems = [];
                    for (var ci = 0; ci < item.dir.childrenArr.length; ci++) {
                        var cd = item.dir.childrenArr[ci];
                        innerItems.push({ value: cd.value, isDir: true, dir: cd, name: cd.name });
                    }
                    for (var fi = 0; fi < item.dir.files.length; fi++) {
                        var ff = item.dir.files[fi];
                        innerItems.push({ value: ff.value, isDir: false, file: ff, name: ff.name, node: ff.node });
                    }
                    var innerW = cw - 4;
                    var innerH = ch - headerH - 4;
                    if (innerItems.length > 0 && innerW > 10 && innerH > 10) {
                        squarify(innerItems, 0, 0, innerW, innerH);
                        html += renderTreemapCells(innerItems, 0, headerH, metricRange, cw, ch);
                    }
                }
                html += '</div>';
            } else {
                var color = getTreemapColor(item.node, treemapColorMetric, metricRange);
                html += '<div class="treemap-cell treemap-file" data-node-id="' + escapeHtml(item.node.id) + '" ' +
                    'style="left:' + x + 'px;top:' + y + 'px;width:' + cw + 'px;height:' + ch + 'px;background:' + color + '">';
                if (cw > 40 && ch > 16) {
                    html += '<span class="treemap-cell-label">' + escapeHtml(item.name) + '</span>';
                }
                if (cw > 50 && ch > 30) {
                    html += '<span class="treemap-cell-value">' + (item.node[treemapSizeMetric] || 0).toLocaleString() + '</span>';
                }
                html += '</div>';
            }
        }
        return html;
    }

    function updateTreemapBreadcrumb() {
        var bc = $('#treemap-breadcrumb');
        if (!bc) return;
        var html = '<span class="treemap-crumb treemap-crumb-root" data-path="">root</span>';
        if (treemapZoomPath) {
            var parts = treemapZoomPath.split('/');
            for (var i = 0; i < parts.length; i++) {
                var partial = parts.slice(0, i + 1).join('/');
                html += '<span class="treemap-crumb-sep">›</span>';
                html += '<span class="treemap-crumb" data-path="' + escapeHtml(partial) + '">' + escapeHtml(parts[i]) + '</span>';
            }
        }
        bc.innerHTML = html;

        // Click handlers
        var crumbs = bc.querySelectorAll('.treemap-crumb');
        for (var i = 0; i < crumbs.length; i++) {
            crumbs[i].addEventListener('click', function() {
                treemapZoomPath = this.dataset.path;
                treemapRenderedW = 0; treemapRenderedH = 0;
                renderTreemap();
            });
        }
    }

    // ============================================================
    // Chord Diagram View
    // ============================================================
    var chordGroupBy = 'directory';
    var chordTooltipEl = null;

    function setupChord() {
        var groupSelect = $('#chord-group-by');
        if (groupSelect) groupSelect.addEventListener('change', function() {
            chordGroupBy = this.value;
            chordIsolatedGroups = [];
            chordHoverGroup = -1;
            // Drilling only means something for directories, and a flow
            // selection names groups that the new grouping does not have.
            chordDrillPath = [];
            chordPanelMode = 'groups';
            chordFlowSelection = null;
            renderChord();
        });
        var minSelect = $('#chord-min-flow');
        if (minSelect) minSelect.addEventListener('change', function() {
            chordMinFlow = parseInt(this.value, 10) || 1;
            renderChord();
        });

        // The panel lists the groups. Clicking a row isolates it, hovering one
        // previews the isolation — delegation, because the rows are rebuilt on
        // every render.
        var backBtn = $('#chord-panel-back');
        if (backBtn) backBtn.addEventListener('click', closeChordFlows);
        var upBtn = $('#chord-panel-up');
        if (upBtn) upBtn.addEventListener('click', function() {
            if (!chordDrillPath.length) return;
            chordDrillPath.pop();
            chordIsolatedGroups = [];
            chordHoverGroup = -1;
            chordPanelMode = 'groups';
            chordFlowSelection = null;
            renderChord();
        });

        var panelBody = $('#chord-panel-body');
        if (panelBody) {
            panelBody.addEventListener('click', function(e) {
                // A flow row follows the same rule as every other list in
                // Aura: a plain click selects and focuses, it never opens the
                // editor — the shared right-click menu does that.
                var flowRow = e.target.closest ? e.target.closest('.chord-flow-row') : null;
                if (flowRow) {
                    var graphTab = document.querySelector('.tab-btn[data-tab="graph"]');
                    if (graphTab) graphTab.click();
                    window.dispatchEvent(new MessageEvent('message', {
                        data: { type: 'focusNode', payload: { nodeId: flowRow.dataset.from, reveal: true } },
                    }));
                    return;
                }
                var drillBtn = e.target.closest ? e.target.closest('.chord-drill') : null;
                if (drillBtn) {
                    drillIntoGroup(parseInt(drillBtn.dataset.drill, 10));
                    return;
                }
                var row = e.target.closest ? e.target.closest('.chord-panel-row') : null;
                if (!row) return;
                toggleChordIsolation(parseInt(row.dataset.group, 10), e.shiftKey);
                refreshChordEmphasis();
            });
            panelBody.addEventListener('mouseover', function(e) {
                var row = e.target.closest ? e.target.closest('.chord-panel-row') : null;
                chordHoverGroup = row ? parseInt(row.dataset.group, 10) : -1;
                refreshChordEmphasis();
            });
            panelBody.addEventListener('mouseleave', function() {
                chordHoverGroup = -1;
                refreshChordEmphasis();
            });
            panelBody.addEventListener('contextmenu', function(e) {
                var flowRow = e.target.closest ? e.target.closest('.chord-flow-row') : null;
                if (!flowRow) return;
                openFileMenu(e, flowRow.dataset.from);
            });
        }
    }

    /** Directories we drilled into, outermost first ('' = the whole repo). */
    var chordDrillPath = [];
    /** Groups isolated by a click (Shift+click adds one). Sticky. */
    var chordIsolatedGroups = [];
    /** Group under the pointer, -1 when none. A hover wins over the isolation. */
    var chordHoverGroup = -1;
    /** Ribbons thinner than this are not drawn (long-tail noise). */
    var chordMinFlow = 1;
    /** Last render, kept for the emphasis (the rows are DOM, not data). */
    var chordViewState = null;

    /**
     * Dim everything but one group's ribbons and the arcs it talks to.
     * `gi` -1 restores the full diagram. The panel rows follow: `.isolated`
     * marks the clicked group, `.hover` the pointed one.
     */
    function isChordIsolated(gi) {
        return chordIsolatedGroups.indexOf(gi) !== -1;
    }

    /**
     * A plain click isolates that group alone (and clears it if it already was
     * alone); Shift+click adds or removes one, which is how "these three
     * modules" becomes a question the diagram can answer.
     */
    function toggleChordIsolation(gi, additive) {
        if (additive) {
            var at = chordIsolatedGroups.indexOf(gi);
            if (at === -1) chordIsolatedGroups.push(gi);
            else chordIsolatedGroups.splice(at, 1);
            return;
        }
        chordIsolatedGroups = (chordIsolatedGroups.length === 1 && chordIsolatedGroups[0] === gi) ? [] : [gi];
    }

    /**
     * Emphasise a set of groups: `groups` empty means no isolation at all, one
     * entry is the plain click, several come from Shift+click ("me and my two
     * neighbours"). Ribbons touching any member stay bright; their partners'
     * arcs stay visible.
     */
    function applyChordEmphasis(groups) {
        var st = chordViewState;
        if (!st || !st.svg) return;
        var active = groups || [];
        var ribbons = st.svg.querySelectorAll('.chord-ribbon');
        var arcs = st.svg.querySelectorAll('.chord-arc');
        var partners = {};
        if (active.length && st.matrix) {
            for (var m = 0; m < active.length; m++) {
                var gi = active[m];
                for (var j = 0; j < st.matrix.length; j++) {
                    if (j !== gi && (st.matrix[gi][j] || st.matrix[j][gi])) partners[j] = true;
                }
            }
        }
        for (var r = 0; r < ribbons.length; r++) {
            var src = parseInt(ribbons[r].dataset.source, 10);
            var tgt = parseInt(ribbons[r].dataset.target, 10);
            var touches = active.length === 0 || active.indexOf(src) !== -1 || active.indexOf(tgt) !== -1;
            ribbons[r].classList.toggle('chord-dimmed', !touches);
            ribbons[r].setAttribute('fill-opacity', !touches ? '0.35' : (active.length === 0 ? '0.45' : '0.65'));
        }
        for (var a = 0; a < arcs.length; a++) {
            var g = parseInt(arcs[a].dataset.group, 10);
            var keep = active.length === 0 || active.indexOf(g) !== -1 || partners[g];
            arcs[a].classList.toggle('chord-dimmed', !keep);
        }
        var rows = document.querySelectorAll('#chord-panel-body .chord-panel-row');
        for (var k = 0; k < rows.length; k++) {
            var rowGroup = parseInt(rows[k].dataset.group, 10);
            rows[k].classList.toggle('isolated', isChordIsolated(rowGroup));
            rows[k].classList.toggle('hover', active.indexOf(rowGroup) !== -1 && !isChordIsolated(rowGroup));
        }
    }

    /** The pointed group wins over the isolated ones, so hover is always visible. */
    function refreshChordEmphasis() {
        applyChordEmphasis(chordHoverGroup >= 0 ? [chordHoverGroup] : chordIsolatedGroups);
    }

    // ── Panel: the group list, or the file pairs behind one ribbon ───────────
    var chordPanelMode = 'groups';   // 'groups' | 'flows'
    var chordFlowSelection = null;   // { i, j } — the ribbon being read
    /** How many concrete pairs a ribbon shows before it says "and N more". */
    var CHORD_FLOW_ROWS = 8;

    // The panel is a floating window of the same family as the 3D graph's
    // palettes: dragged by its header, position remembered. Coordinates are
    // relative to #chord-stage, its offsetParent, so the panel always belongs
    // to the chord tab and a window resize never strands it outside the canvas.
    var CHORD_PANEL_POS_KEY = 'aura.chord.panel.pos';

    function readChordPanelPos() {
        try {
            var raw = window.localStorage.getItem(CHORD_PANEL_POS_KEY);
            if (!raw) return null;
            var pos = JSON.parse(raw);
            if (typeof pos.left !== 'number' || typeof pos.top !== 'number') return null;
            return pos;
        } catch (_) { /* private mode, or a hand-edited key */
            return null;
        }
    }

    function saveChordPanelPos() {
        var panel = $('#chord-panel');
        if (!panel) return;
        try {
            window.localStorage.setItem(CHORD_PANEL_POS_KEY, JSON.stringify({
                left: Math.round(parseFloat(panel.style.left) || 0),
                top: Math.round(parseFloat(panel.style.top) || 0)
            }));
        } catch (_) { /* private mode */ }
    }

    /** Keep the whole card inside the stage: never half out of the tab. */
    function placeChordPanel(left, top) {
        var panel = $('#chord-panel');
        var stage = $('#chord-stage');
        if (!panel || !stage) return;
        var maxLeft = Math.max(0, stage.clientWidth - panel.offsetWidth);
        var maxTop = Math.max(0, stage.clientHeight - panel.offsetHeight);
        panel.style.left = Math.round(Math.min(Math.max(0, left), maxLeft)) + 'px';
        panel.style.top = Math.round(Math.min(Math.max(0, top), maxTop)) + 'px';
    }

    function restoreChordPanelPos() {
        var pos = readChordPanelPos();
        var stage = $('#chord-stage');
        // Nothing to measure while the chord tab is hidden (display: none):
        // every render calls this again, so the first visible one applies it.
        if (!pos || !stage || !stage.clientWidth || !stage.clientHeight) return;
        placeChordPanel(pos.left, pos.top);
    }

    function wireChordPanelDrag() {
        var panel = $('#chord-panel');
        if (!panel) return;
        var head = panel.querySelector('.float-window-header');
        if (!head || head.dataset.dragWired === '1') return;
        head.dataset.dragWired = '1';
        var dragging = false, ox = 0, oy = 0;
        head.addEventListener('mousedown', function (e) {
            if (e.button !== 0) return;
            var tag = e.target && e.target.tagName;
            if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT') return;
            var rect = panel.getBoundingClientRect();
            var host = $('#chord-stage').getBoundingClientRect();
            dragging = true;
            ox = e.clientX - rect.left;
            oy = e.clientY - rect.top;
            // Pin the geometry the CSS gave it before the first move.
            panel.style.left = (rect.left - host.left) + 'px';
            panel.style.top = (rect.top - host.top) + 'px';
            e.preventDefault();
        });
        document.addEventListener('mousemove', function (e) {
            if (!dragging) return;
            var host = $('#chord-stage').getBoundingClientRect();
            placeChordPanel(e.clientX - host.left - ox, e.clientY - host.top - oy);
        });
        document.addEventListener('mouseup', function () {
            if (!dragging) return;
            dragging = false;
            saveChordPanelPos();
        });
    }

    function renderChordPanel() {
        var body = $('#chord-panel-body');
        var back = $('#chord-panel-back');
        var up = $('#chord-panel-up');
        if (back) back.classList.toggle('hidden', chordPanelMode !== 'flows');
        if (up) {
            up.classList.toggle('hidden', chordDrillPath.length === 0);
            up.textContent = '↩ ' + (chordDrillPath[chordDrillPath.length - 1] || '');
            up.title = 'Leave ' + (chordDrillPath.join('/') || '') + '/ and group one level higher';
        }
        if (!body) return;
        if (!chordViewState) { body.innerHTML = ''; return; }

        // The selection can name groups that no longer exist (new grouping,
        // fewer groups): fall back to the list instead of rendering blanks.
        if (chordFlowSelection && (chordFlowSelection.i >= chordViewState.groupNames.length
            || chordFlowSelection.j >= chordViewState.groupNames.length)) {
            chordPanelMode = 'groups';
            chordFlowSelection = null;
        }
        var title = $('#chord-panel-title');
        if (title) {
            title.textContent = (chordPanelMode === 'flows' && chordFlowSelection)
                ? chordViewState.groupNames[chordFlowSelection.i] + ' ↔ ' + chordViewState.groupNames[chordFlowSelection.j]
                : '🏷 Groups';
        }

        if (chordPanelMode === 'flows' && chordFlowSelection) {
            body.innerHTML = chordFlowsHtml(chordFlowSelection.i, chordFlowSelection.j);
            return;
        }
        body.innerHTML = chordGroupsHtml();
    }

    function chordGroupsHtml() {
        var st = chordViewState;
        var G = st.groupNames.length;
        var canDrill = chordGroupBy === 'directory';
        var html = '';
        for (var i = 0; i < G; i++) {
            var outFlow = 0, inFlow = 0;
            for (var j = 0; j < G; j++) {
                outFlow += st.matrix[i][j];
                inFlow += st.matrix[j][i];
            }
            var name = st.groupNames[i];
            var drill = (canDrill && st.drillable[i]) ? '<button type="button" class="chord-drill"' +
                ' data-drill="' + i + '" title="Drill into ' + escapeHtml(name) + '/">↳</button>' : '';
            html += '<div class="chord-panel-row" data-group="' + i + '"' +
                    ' title="' + escapeHtml(name) + ' — ' + st.groupSizes[i] + ' files, ' +
                    outFlow + ' out, ' + inFlow + ' in. Click to isolate.">' +
                '<span class="chord-legend-swatch" style="background:' + CHORD_PALETTE[i % CHORD_PALETTE.length] + '"></span>' +
                '<span class="chord-panel-name">' + escapeHtml(name) + '</span>' +
                '<span class="chord-panel-flows">↑' + outFlow + ' ↓' + inFlow + '</span>' +
                '<span class="chord-panel-count">' + st.groupSizes[i] + '</span>' + drill + '</div>';
        }
        return html;
    }

    /**
     * The concrete files behind a ribbon, both ways. A ribbon says "these two
     * groups talk"; this says which files do the talking, which is the only
     * thing you can act on.
     */
    function chordFlowsHtml(i, j) {
        var st = chordViewState;
        var a = st.groupNames[i], b = st.groupNames[j];
        var out = st.pairFlows[i + '>' + j] || [];
        var back = st.pairFlows[j + '>' + i] || [];

        function block(title, list, fromGroup) {
            if (list.length === 0) return '';
            var rows = '';
            for (var k = 0; k < list.length && k < CHORD_FLOW_ROWS; k++) {
                rows += '<div class="chord-flow-row" data-from="' + escapeHtml(list[k].from) + '"' +
                    ' title="' + escapeHtml(list[k].from + '  →  ' + list[k].to
                        + '\nClick: focus in the graph · right-click: the file menu') + '">' +
                    '<span class="chord-flow-from">' + escapeHtml(shortName(list[k].from)) + '</span>' +
                    '<span class="chord-flow-arrow">→</span>' +
                    '<span class="chord-flow-to">' + escapeHtml(shortName(list[k].to)) + '</span></div>';
            }
            if (list.length > CHORD_FLOW_ROWS) {
                rows += '<div class="chord-flow-more">and ' + (list.length - CHORD_FLOW_ROWS) + ' more</div>';
            }
            return '<div class="chord-flow-head">' + escapeHtml(title) +
                ' <span class="chord-flow-count">' + list.length + '</span></div>' + rows;
        }

        var html = block(a + ' → ' + b, out, i) + block(b + ' → ' + a, back, j);
        return html || '<div class="chord-flow-empty">No flows in this direction.</div>';
    }

    /** One level deeper: the group's sub-directories become the groups. */
    function drillIntoGroup(gi) {
        var st = chordViewState;
        if (!st || !st.groupNames[gi] || chordGroupBy !== 'directory') return false;
        var segment = st.groupNames[gi];
        if (segment === '(root)') return false;
        chordDrillPath.push(segment);
        chordIsolatedGroups = [];
        chordHoverGroup = -1;
        chordPanelMode = 'groups';
        chordFlowSelection = null;
        renderChord();
        return true;
    }

    function openChordFlows(i, j) {
        chordPanelMode = 'flows';
        chordFlowSelection = { i: i, j: j };
        renderChordPanel();
    }

    function closeChordFlows() {
        chordPanelMode = 'groups';
        chordFlowSelection = null;
        renderChordPanel();
    }

    // 10 distinct muted colors for groups
    var CHORD_PALETTE = [
        '#4fc3f7', '#81c784', '#ffd54f', '#ff8a65', '#ce93d8',
        '#4dd0e1', '#e57373', '#64b5f6', '#ffb74d', '#a1887f',
        '#90a4ae', '#aed581', '#f48fb1', '#80deea', '#fff176'
    ];

    function renderChord() {
        syncCtx();
        var container = $('#chord-container');
        if (!container || !graphData) return;

        // The panel is a floating palette: wire the drag once, then re-apply the
        // remembered spot (silently skipped until the stage has a box).
        wireChordPanelDrag();
        restoreChordPanelPos();

        var allNodes = queriedNodes();
        var links = graphData.links || [];
        if (allNodes.length === 0) {
            container.innerHTML = '<div style="padding:24px;opacity:0.5">No data to display</div>';
            return;
        }

        // Drilled into a directory: only its children take part in the diagram,
        // and the group key becomes the next path segment.
        var drillPrefix = chordDrillPath.length ? chordDrillPath.join('/') + '/' : '';

        // Build groups
        function groupKey(n) {
            if (chordGroupBy === 'language') return n.language || 'unknown';
            if (chordGroupBy === 'layer') return n.layer || 'unlayered';
            if (chordGroupBy === 'community') {
                var cid = communityMap[n.id];
                if (cid != null && communityNames[cid]) return communityNames[cid].name;
                return 'ungrouped';
            }
            if (drillPrefix) {
                if (n.id.indexOf(drillPrefix) !== 0) return null;
                var rest = n.id.slice(drillPrefix.length).split('/');
                return rest.length > 1 ? rest[0] : '(root)';
            }
            // directory: first path segment
            var parts = n.id.split('/');
            return parts.length > 1 ? parts[0] : '.';
        }

        var nodes = [];
        for (var an = 0; an < allNodes.length; an++) {
            if (groupKey(allNodes[an]) !== null) nodes.push(allNodes[an]);
        }
        if (nodes.length === 0) {
            container.innerHTML = '<div style="padding:24px;opacity:0.5">Nothing under this directory — go back up</div>';
            return;
        }

        // Assign each node to a group; a group is drillable when a file below it
        // has one more directory level.
        var groupNames = [];
        var groupMap = {}; // groupName → index
        var nodeToGroup = {};
        var groupDrillable = {};
        var depth = chordDrillPath.length;
        for (var i = 0; i < nodes.length; i++) {
            var gk = groupKey(nodes[i]);
            if (groupMap[gk] === undefined) {
                groupMap[gk] = groupNames.length;
                groupNames.push(gk);
            }
            nodeToGroup[nodes[i].id] = groupMap[gk];
            var dirs = nodes[i].id.split('/');
            if (dirs.length - 1 > depth + 1) groupDrillable[groupMap[gk]] = true;
        }

        var G = groupNames.length;
        if (G < 2) {
            container.innerHTML = '<div style="padding:24px;opacity:0.5">Only 1 group found — try a different grouping</div>';
            return;
        }

        // Build G×G adjacency matrix (flow counts between groups)
        var pairFlows = {}; // "i>j" → [{ from, to }]
        var matrix = [];
        for (var i = 0; i < G; i++) {
            matrix[i] = new Array(G);
            for (var j = 0; j < G; j++) matrix[i][j] = 0;
        }
        for (var k = 0; k < links.length; k++) {
            var link = links[k];
            var src = typeof link.source === 'object' ? link.source.id : link.source;
            var tgt = typeof link.target === 'object' ? link.target.id : link.target;
            var gi = nodeToGroup[src], gj = nodeToGroup[tgt];
            if (gi !== undefined && gj !== undefined && gi !== gj) {
                matrix[gi][gj] += 1;
                // The ribbon is a sum: keep the concrete pairs so a click can
                // open them instead of only counting them.
                var pairKey = gi + '>' + gj;
                (pairFlows[pairKey] || (pairFlows[pairKey] = [])).push({ from: src, to: tgt });
            }
        }

        // Group sizes (file count)
        var groupSizes = new Array(G);
        for (var i = 0; i < G; i++) groupSizes[i] = 0;
        for (var i = 0; i < nodes.length; i++) {
            groupSizes[nodeToGroup[nodes[i].id]]++;
        }

        // Stats
        var totalFlows = 0;
        for (var i = 0; i < G; i++) for (var j = 0; j < G; j++) totalFlows += matrix[i][j];
        // Counters go to the shared status bar: one vocabulary, one place.
        renderStatus('chord', nodes.length, G + ' groups · ' + totalFlows + ' cross-group dependencies'
            + (chordMinFlow > 1 ? ' · min flow ' + chordMinFlow : '')
            + (drillPrefix ? ' · in ' + drillPrefix : ''));

        // Compute chord layout
        // Row sums for arc sizing
        var rowSums = new Array(G);
        for (var i = 0; i < G; i++) {
            rowSums[i] = 0;
            for (var j = 0; j < G; j++) rowSums[i] += matrix[i][j] + matrix[j][i];
        }
        // Minimum arc size so every group is visible
        var minArc = 0.02;
        var totalSum = 0;
        for (var i = 0; i < G; i++) totalSum += rowSums[i];
        if (totalSum === 0) totalSum = 1;

        var padAngle = 0.03;
        var totalPad = padAngle * G;
        var available = 2 * Math.PI - totalPad;

        // Arc angles
        var arcs = []; // { startAngle, endAngle, index }
        var angle = 0;
        for (var i = 0; i < G; i++) {
            var frac = rowSums[i] / totalSum;
            if (frac < minArc) frac = minArc;
            var arcLen = frac * available;
            arcs.push({ startAngle: angle, endAngle: angle + arcLen, index: i });
            angle += arcLen + padAngle;
        }
        // Normalize to fit exactly in 2π
        var scale = (2 * Math.PI) / angle;
        for (var i = 0; i < G; i++) {
            arcs[i].startAngle *= scale;
            arcs[i].endAngle *= scale;
        }

        // SVG dimensions
        var rect = container.getBoundingClientRect();
        var W = rect.width || 600;
        var H = rect.height || 600;
        var size = Math.min(W, H);
        // The group names sit outside the arc: reserve a band for them, or a long
        // name runs off the SVG (at 0.40 × size it did). The band also decides
        // how many characters a label may keep — the panel carries the full name.
        var labelBand = Math.min(170, size * 0.22);
        var outerR = Math.max(70, size / 2 - labelBand);
        var innerR = outerR - 14;
        var maxNameChars = Math.max(6, Math.floor(labelBand / 6.4) - 8);

        var cx = W / 2;
        var cy = H / 2;

        var svgNS = 'http://www.w3.org/2000/svg';

        function arcPath(r1, r2, a1, a2) {
            var x1o = cx + r2 * Math.cos(a1), y1o = cy + r2 * Math.sin(a1);
            var x2o = cx + r2 * Math.cos(a2), y2o = cy + r2 * Math.sin(a2);
            var x1i = cx + r1 * Math.cos(a2), y1i = cy + r1 * Math.sin(a2);
            var x2i = cx + r1 * Math.cos(a1), y2i = cy + r1 * Math.sin(a1);
            var large = (a2 - a1) > Math.PI ? 1 : 0;
            return 'M' + x1o + ',' + y1o +
                   ' A' + r2 + ',' + r2 + ' 0 ' + large + ' 1 ' + x2o + ',' + y2o +
                   ' L' + x1i + ',' + y1i +
                   ' A' + r1 + ',' + r1 + ' 0 ' + large + ' 0 ' + x2i + ',' + y2i +
                   ' Z';
        }

        // Ribbon path: quad bezier through center
        function ribbonPath(srcArc, srcStart, srcEnd, tgtArc, tgtStart, tgtEnd) {
            var r = innerR;
            var sx1 = cx + r * Math.cos(srcStart), sy1 = cy + r * Math.sin(srcStart);
            var sx2 = cx + r * Math.cos(srcEnd), sy2 = cy + r * Math.sin(srcEnd);
            var tx1 = cx + r * Math.cos(tgtStart), ty1 = cy + r * Math.sin(tgtStart);
            var tx2 = cx + r * Math.cos(tgtEnd), ty2 = cy + r * Math.sin(tgtEnd);
            return 'M' + sx1 + ',' + sy1 +
                   ' A' + r + ',' + r + ' 0 0 1 ' + sx2 + ',' + sy2 +
                   ' Q' + cx + ',' + cy + ' ' + tx1 + ',' + ty1 +
                   ' A' + r + ',' + r + ' 0 0 1 ' + tx2 + ',' + ty2 +
                   ' Q' + cx + ',' + cy + ' ' + sx1 + ',' + sy1 +
                   ' Z';
        }

        // Assign sub-arc angles for ribbons
        // For each group, divide its arc proportionally among its flows
        var arcPositions = []; // [i] → current angle offset within arc
        for (var i = 0; i < G; i++) arcPositions[i] = arcs[i].startAngle;

        // Compute ribbons
        var ribbons = [];
        for (var i = 0; i < G; i++) {
            for (var j = i + 1; j < G; j++) {
                var flow_ij = matrix[i][j];
                var flow_ji = matrix[j][i];
                var total = flow_ij + flow_ji;
                if (total === 0) continue;

                var arcI = arcs[i], arcJ = arcs[j];
                var arcILen = arcI.endAngle - arcI.startAngle;
                var arcJLen = arcJ.endAngle - arcJ.startAngle;
                var sumI = rowSums[i] || 1, sumJ = rowSums[j] || 1;

                // Source portion on arc i
                var srcSpan = (total / sumI) * arcILen;
                var srcStart = arcPositions[i];
                var srcEnd = srcStart + srcSpan;
                arcPositions[i] = srcEnd;

                // Target portion on arc j
                var tgtSpan = (total / sumJ) * arcJLen;
                var tgtStart = arcPositions[j];
                var tgtEnd = tgtStart + tgtSpan;
                arcPositions[j] = tgtEnd;

                ribbons.push({
                    source: i, target: j,
                    flow_ij: flow_ij, flow_ji: flow_ji,
                    srcStart: srcStart, srcEnd: srcEnd,
                    tgtStart: tgtStart, tgtEnd: tgtEnd
                });
            }
        }

        // Build SVG
        var svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
        svg.setAttribute('width', W);
        svg.setAttribute('height', H);

        // Ribbons — a gradient along the length, from the source colour to the
        // target colour, so which way the dependency leans is visible without a
        // tooltip. Direction is per ribbon, hence one gradient per ribbon.
        var defs = document.createElementNS(svgNS, 'defs');
        svg.appendChild(defs);
        var ribbonGroup = document.createElementNS(svgNS, 'g');
        ribbonGroup.setAttribute('class', 'chord-ribbons');
        var drawnFlows = 0;
        for (var k = 0; k < ribbons.length; k++) {
            var rb = ribbons[k];
            var flowTotal = rb.flow_ij + rb.flow_ji;
            if (flowTotal < chordMinFlow) continue;
            drawnFlows++;

            var path = document.createElementNS(svgNS, 'path');
            path.setAttribute('d', ribbonPath(
                rb.source, rb.srcStart, rb.srcEnd,
                rb.target, rb.tgtStart, rb.tgtEnd
            ));
            var srcColor = CHORD_PALETTE[rb.source % CHORD_PALETTE.length];
            var tgtColor = CHORD_PALETTE[rb.target % CHORD_PALETTE.length];

            // Anchor the gradient on the two arc mid-points, at the inner radius:
            // that is where the ribbon actually leaves and lands.
            var srcMid = (rb.srcStart + rb.srcEnd) / 2;
            var tgtMid = (rb.tgtStart + rb.tgtEnd) / 2;
            var gradId = 'chord-grad-' + k;
            var grad = document.createElementNS(svgNS, 'linearGradient');
            grad.setAttribute('id', gradId);
            grad.setAttribute('gradientUnits', 'userSpaceOnUse');
            grad.setAttribute('x1', cx + innerR * Math.cos(srcMid));
            grad.setAttribute('y1', cy + innerR * Math.sin(srcMid));
            grad.setAttribute('x2', cx + innerR * Math.cos(tgtMid));
            grad.setAttribute('y2', cy + innerR * Math.sin(tgtMid));
            var stopFrom = document.createElementNS(svgNS, 'stop');
            stopFrom.setAttribute('offset', '0%');
            stopFrom.setAttribute('stop-color', srcColor);
            stopFrom.setAttribute('stop-opacity', '0.75');
            var stopTo = document.createElementNS(svgNS, 'stop');
            stopTo.setAttribute('offset', '100%');
            stopTo.setAttribute('stop-color', tgtColor);
            stopTo.setAttribute('stop-opacity', '0.25');
            grad.appendChild(stopFrom);
            grad.appendChild(stopTo);
            defs.appendChild(grad);

            path.setAttribute('fill', 'url(#' + gradId + ')');
            path.setAttribute('fill-opacity', '0.45');
            path.setAttribute('stroke', srcColor);
            path.setAttribute('stroke-opacity', '0.5');
            path.setAttribute('stroke-width', '0.5');
            path.setAttribute('class', 'chord-ribbon');
            path.dataset.source = rb.source;
            path.dataset.target = rb.target;
            path.dataset.flowIj = rb.flow_ij;
            path.dataset.flowJi = rb.flow_ji;
            ribbonGroup.appendChild(path);
        }
        svg.appendChild(ribbonGroup);

        // Arcs
        var arcGroup = document.createElementNS(svgNS, 'g');
        arcGroup.setAttribute('class', 'chord-arcs');
        for (var i = 0; i < G; i++) {
            var arc = arcs[i];
            var path = document.createElementNS(svgNS, 'path');
            path.setAttribute('d', arcPath(innerR, outerR, arc.startAngle, arc.endAngle));
            path.setAttribute('fill', CHORD_PALETTE[i % CHORD_PALETTE.length]);
            path.setAttribute('class', 'chord-arc');
            path.dataset.group = i;
            arcGroup.appendChild(path);

            // Label
            var midAngle = (arc.startAngle + arc.endAngle) / 2;
            var labelR = outerR + 8;
            var lx = cx + labelR * Math.cos(midAngle);
            var ly = cy + labelR * Math.sin(midAngle);
            var text = document.createElementNS(svgNS, 'text');
            text.setAttribute('x', lx);
            text.setAttribute('y', ly);
            text.setAttribute('class', 'chord-label');
            text.dataset.group = i;
            // Rotate so text follows the arc
            var deg = midAngle * 180 / Math.PI;
            if (deg > 90 && deg < 270) {
                text.setAttribute('transform', 'rotate(' + (deg + 180) + ',' + lx + ',' + ly + ')');
                text.setAttribute('text-anchor', 'end');
            } else {
                text.setAttribute('transform', 'rotate(' + deg + ',' + lx + ',' + ly + ')');
                text.setAttribute('text-anchor', 'start');
            }
            var label = groupNames[i];
            if (label.length > maxNameChars) label = label.slice(0, Math.max(1, maxNameChars - 1)) + '…';
            text.textContent = label + ' (' + groupSizes[i] + ')';
            arcGroup.appendChild(text);
        }
        svg.appendChild(arcGroup);

        container.innerHTML = '';
        container.appendChild(svg);

        // Group list — the floating panel on the left, not a strip along the
        // bottom: the strip grew sideways with the number of groups.
        chordViewState = {
            svg: svg,
            matrix: matrix,
            groupNames: groupNames,
            groupSizes: groupSizes,
            pairFlows: pairFlows,
            drillable: groupDrillable,
        };
        chordIsolatedGroups = chordIsolatedGroups.filter(function (g) { return g < G; });
        renderChordPanel();

        // Tooltip
        if (!chordTooltipEl) {
            chordTooltipEl = document.createElement('div');
            chordTooltipEl.className = 'chord-tooltip';
            document.body.appendChild(chordTooltipEl);
        }

        // Interactions
        svg.addEventListener('mouseover', function(e) {
            var ribbon = e.target.closest('.chord-ribbon');
            var arc = e.target.closest('.chord-arc') || e.target.closest('.chord-label');

            if (ribbon) {
                var si = parseInt(ribbon.dataset.source);
                var ti = parseInt(ribbon.dataset.target);
                // Dim everything except this ribbon and its arcs
                var allRibbons = svg.querySelectorAll('.chord-ribbon');
                var allArcs = svg.querySelectorAll('.chord-arc');
                for (var r = 0; r < allRibbons.length; r++) allRibbons[r].classList.add('chord-dimmed');
                for (var a = 0; a < allArcs.length; a++) allArcs[a].classList.add('chord-dimmed');
                ribbon.classList.remove('chord-dimmed');
                ribbon.setAttribute('fill-opacity', '0.6');
                // Highlight source/target arcs
                for (var a = 0; a < allArcs.length; a++) {
                    var gi = parseInt(allArcs[a].dataset.group);
                    if (gi === si || gi === ti) allArcs[a].classList.remove('chord-dimmed');
                }
                // Tooltip
                chordHoverGroup = -1;
                var rowsEls = document.querySelectorAll('#chord-panel-body .chord-panel-row');
                for (var rw = 0; rw < rowsEls.length; rw++) {
                    var rg = parseInt(rowsEls[rw].dataset.group, 10);
                    rowsEls[rw].classList.toggle('hover', rg === si || rg === ti);
                }
                chordTooltipEl.innerHTML =
                    '<div class="chord-tooltip-title">' + escapeHtml(groupNames[si]) + ' ↔ ' + escapeHtml(groupNames[ti]) + '</div>' +
                    '<div class="chord-tooltip-meta">' +
                    escapeHtml(groupNames[si]) + ' → ' + escapeHtml(groupNames[ti]) + ': <strong>' + ribbon.dataset.flowIj + '</strong><br>' +
                    escapeHtml(groupNames[ti]) + ' → ' + escapeHtml(groupNames[si]) + ': <strong>' + ribbon.dataset.flowJi + '</strong></div>';
                chordTooltipEl.classList.add('visible');
                placeCursorTooltip(chordTooltipEl, e.clientX, e.clientY);
            } else if (arc) {
                var gi = parseInt(arc.dataset.group);
                // One implementation for hover, isolation and the panel rows:
                // the arc used to dim by hand, which is how the two halves of
                // this view drifted apart.
                chordHoverGroup = gi;
                refreshChordEmphasis();
                // Tooltip
                var inFlow = 0, outFlow = 0;
                for (var j = 0; j < G; j++) {
                    outFlow += matrix[gi][j];
                    inFlow += matrix[j][gi];
                }
                chordTooltipEl.innerHTML =
                    '<div class="chord-tooltip-title">' + escapeHtml(groupNames[gi]) + '</div>' +
                    '<div class="chord-tooltip-meta">' + groupSizes[gi] + ' files<br>' +
                    'Outgoing: ' + outFlow + ' · Incoming: ' + inFlow + '</div>';
                chordTooltipEl.classList.add('visible');
                placeCursorTooltip(chordTooltipEl, e.clientX, e.clientY);
            } else {
                // Back to the sticky state: a click on the panel must survive the
                // mouse leaving the diagram.
                chordHoverGroup = -1;
                refreshChordEmphasis();
                chordTooltipEl.classList.remove('visible');
            }
        });

        // Click an arc or its label: same isolation as a click on the panel row,
        // because that is the gesture people try first.
        svg.addEventListener('click', function(e) {
            // A ribbon is a sum: read the files behind it.
            var ribbonEl = e.target.closest ? e.target.closest('.chord-ribbon') : null;
            if (ribbonEl) {
                openChordFlows(parseInt(ribbonEl.dataset.source, 10), parseInt(ribbonEl.dataset.target, 10));
                return;
            }
            var arcEl = e.target.closest ? (e.target.closest('.chord-arc') || e.target.closest('.chord-label')) : null;
            if (!arcEl || !arcEl.dataset.group) return;
            toggleChordIsolation(parseInt(arcEl.dataset.group, 10), e.shiftKey);
            chordHoverGroup = -1;
            refreshChordEmphasis();
        });

        // Double-click an arc to go one directory deeper (the ↳ button on the
        // row does the same, and it is the discoverable one).
        svg.addEventListener('dblclick', function(e) {
            var arcEl = e.target.closest ? (e.target.closest('.chord-arc') || e.target.closest('.chord-label')) : null;
            if (!arcEl || !arcEl.dataset.group) return;
            drillIntoGroup(parseInt(arcEl.dataset.group, 10));
        });

        svg.addEventListener('mousemove', function(e) {
            if (chordTooltipEl.classList.contains('visible')) {
                placeCursorTooltip(chordTooltipEl, e.clientX, e.clientY);
            }
        });

        svg.addEventListener('mouseleave', function() {
            chordHoverGroup = -1;
            refreshChordEmphasis();
            if (chordTooltipEl) chordTooltipEl.classList.remove('visible');
        });

        // A re-render (new grouping, new query, new min flow) keeps the panel
        // honest: the isolation may point at a group that no longer exists.
        chordIsolatedGroups = chordIsolatedGroups.filter(function (g) { return g < G; });
        chordHoverGroup = -1;
        refreshChordEmphasis();
    }

    // ============================================================
    // Timeline Chart View
    // ============================================================
    var tchartMetric = 'loc';
    var tchartTooltipEl = null;
    var tchartCachedSnapshots = null; // cached computed data

    function setupTimelineChart() {
        var metricSelect = $('#tchart-metric');
        if (metricSelect) metricSelect.addEventListener('change', function() {
            tchartMetric = this.value;
            renderTimelineChart();
        });
    }

    /**
     * Reconstruct aggregate metrics at each commit by walking backward from HEAD.
     * Returns array of { hash, date, author, message, loc, files, complexity, totalComplexity }
     * ordered oldest → newest, plus a HEAD entry at the end.
     */
    function computeTimelineSnapshots() {
        syncCtx();
        if (tchartCachedSnapshots) return tchartCachedSnapshots;
        if (!graphData || timelineCommits.length === 0) return null;

        var nodes = graphData.nodes || [];

        // HEAD aggregate
        var headLoc = 0, headComplexity = 0;
        var headNodeStates = {}; // id → { loc, complexity }
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            headLoc += (n.linesOfCode || 0);
            headComplexity += (n.complexity || 0);
            headNodeStates[n.id] = { loc: n.linesOfCode || 0, complexity: n.complexity || 0 };
        }

        // Walk commits newest→oldest (index 0 = newest)
        // At each commit, reconstruct the state BEFORE that commit
        // by reversing the delta
        var snapshots = [];
        var currentLoc = headLoc;
        var currentComplexity = headComplexity;
        var currentFiles = nodes.length;
        var currentStates = {};
        for (var k in headNodeStates) currentStates[k] = { loc: headNodeStates[k].loc, complexity: headNodeStates[k].complexity };

        // Add HEAD as the newest point
        snapshots.push({
            hash: 'HEAD',
            date: new Date().toISOString(),
            author: '',
            message: 'Current state (HEAD)',
            loc: currentLoc,
            files: currentFiles,
            complexity: currentFiles > 0 ? currentComplexity / currentFiles : 0,
            totalComplexity: currentComplexity
        });

        var maxScanned = Math.min(timelineScannedCount, timelineCommits.length);
        for (var ci = 0; ci < maxScanned; ci++) {
            var commit = timelineCommits[ci];
            var delta = timelineDeltas[commit.hash];
            if (!delta) continue;

            // Reverse the delta to get state BEFORE this commit:
            // - files added in this commit: remove them (didn't exist before)
            for (var a = 0; a < delta.added.length; a++) {
                var fid = delta.added[a];
                if (currentStates[fid]) {
                    currentLoc -= currentStates[fid].loc;
                    currentComplexity -= currentStates[fid].complexity;
                    delete currentStates[fid];
                    currentFiles--;
                }
            }

            // - files removed in this commit: add them back (existed before)
            //   We don't know their exact size before, but use 0 as estimate
            for (var r = 0; r < delta.removed.length; r++) {
                var fid = delta.removed[r];
                if (!currentStates[fid]) {
                    currentStates[fid] = { loc: 0, complexity: 0 };
                    currentFiles++;
                }
            }

            // - files modified in this commit: restore to previous state
            //   delta.modified[id] has the state AT this commit; we need state BEFORE
            //   Approximate: subtract the difference between current tracked state and delta state
            var modKeys = Object.keys(delta.modified);
            for (var m = 0; m < modKeys.length; m++) {
                var mid = modKeys[m];
                var deltaState = delta.modified[mid];
                if (currentStates[mid]) {
                    // Replace current state with delta state (state AT this commit)
                    // Then on next iteration we'll see the state at the previous commit
                    var oldLoc = currentStates[mid].loc;
                    var oldCplx = currentStates[mid].complexity;
                    var newLoc = deltaState.linesOfCode || 0;
                    var newCplx = deltaState.complexity || 0;
                    currentLoc += (newLoc - oldLoc);
                    currentComplexity += (newCplx - oldCplx);
                    currentStates[mid] = { loc: newLoc, complexity: newCplx };
                }
            }

            snapshots.push({
                hash: commit.hash.slice(0, 7),
                date: commit.date || delta.date,
                author: commit.author || delta.author || '',
                message: commit.message || delta.message || '',
                loc: Math.max(0, currentLoc),
                files: Math.max(0, currentFiles),
                complexity: currentFiles > 0 ? currentComplexity / currentFiles : 0,
                totalComplexity: Math.max(0, currentComplexity)
            });
        }

        // Reverse so oldest is first
        snapshots.reverse();
        tchartCachedSnapshots = snapshots;
        return snapshots;
    }

    function renderTimelineChart() {
        syncCtx();
        var container = $('#tchart-container');
        if (!container) return;

        if (!graphData || timelineCommits.length === 0) {
            container.innerHTML = '<div class="tchart-no-data">No git history available.<br>Use the Time Travel feature (⏱️ button) to scan commits first.</div>';
            return;
        }

        var snapshots = computeTimelineSnapshots();
        if (!snapshots || snapshots.length < 2) {
            container.innerHTML = '<div class="tchart-no-data">Not enough data points yet.<br>Wait for more commits to be scanned.</div>';
            return;
        }

        // Metric to display
        var metricKey = tchartMetric; // loc, files, complexity, totalComplexity
        var metricLabels = { loc: 'Lines of Code', files: 'File Count', complexity: 'Avg Complexity', totalComplexity: 'Total Complexity' };
        var metricLabel = metricLabels[metricKey] || metricKey;

        // Stats
        var statsEl = $('#tchart-stats');
        if (statsEl) statsEl.textContent = snapshots.length + ' data points · ' + metricLabel;

        // Extract values
        var values = [];
        var dates = [];
        for (var i = 0; i < snapshots.length; i++) {
            values.push(snapshots[i][metricKey] || 0);
            dates.push(new Date(snapshots[i].date));
        }

        // Layout
        var rect = container.getBoundingClientRect();
        var W = rect.width || 800;
        var H = rect.height || 400;
        var margin = { top: 20, right: 30, bottom: 50, left: 60 };
        var chartW = W - margin.left - margin.right;
        var chartH = H - margin.top - margin.bottom;

        // Scales
        var minDate = dates[0].getTime();
        var maxDate = dates[dates.length - 1].getTime();
        var dateRange = maxDate - minDate || 1;

        var minVal = 0;
        var maxVal = Math.max.apply(null, values);
        if (maxVal === 0) maxVal = 1;
        // Add 10% padding on top
        maxVal *= 1.1;

        function xScale(d) { return margin.left + ((d.getTime() - minDate) / dateRange) * chartW; }
        function yScale(v) { return margin.top + chartH - ((v - minVal) / (maxVal - minVal)) * chartH; }

        var svgNS = 'http://www.w3.org/2000/svg';
        var svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
        svg.setAttribute('width', W);
        svg.setAttribute('height', H);

        // Gradient for area fill
        var defs = document.createElementNS(svgNS, 'defs');
        var grad = document.createElementNS(svgNS, 'linearGradient');
        grad.setAttribute('id', 'tchart-gradient');
        grad.setAttribute('x1', '0'); grad.setAttribute('y1', '0');
        grad.setAttribute('x2', '0'); grad.setAttribute('y2', '1');
        var stop1 = document.createElementNS(svgNS, 'stop');
        stop1.setAttribute('offset', '0%'); stop1.setAttribute('stop-color', '#4fc3f7'); stop1.setAttribute('stop-opacity', '0.4');
        var stop2 = document.createElementNS(svgNS, 'stop');
        stop2.setAttribute('offset', '100%'); stop2.setAttribute('stop-color', '#4fc3f7'); stop2.setAttribute('stop-opacity', '0.02');
        grad.appendChild(stop1);
        grad.appendChild(stop2);
        defs.appendChild(grad);
        svg.appendChild(defs);

        // Y-axis grid lines + labels
        var yTicks = 5;
        for (var t = 0; t <= yTicks; t++) {
            var val = minVal + (maxVal - minVal) * (t / yTicks);
            var y = yScale(val);
            // Grid line
            var line = document.createElementNS(svgNS, 'line');
            line.setAttribute('x1', margin.left);
            line.setAttribute('x2', W - margin.right);
            line.setAttribute('y1', y); line.setAttribute('y2', y);
            line.setAttribute('class', 'tchart-grid-line');
            svg.appendChild(line);
            // Label
            var text = document.createElementNS(svgNS, 'text');
            text.setAttribute('x', margin.left - 8);
            text.setAttribute('y', y + 3);
            text.setAttribute('text-anchor', 'end');
            text.setAttribute('class', 'tchart-axis-label');
            text.textContent = val >= 1000 ? Math.round(val / 1000) + 'k' : Math.round(val * 10) / 10;
            svg.appendChild(text);
        }

        // X-axis: date labels (sample ~8 ticks)
        var xTickCount = Math.min(snapshots.length, 8);
        var xStep = Math.max(1, Math.floor(snapshots.length / xTickCount));
        for (var i = 0; i < snapshots.length; i += xStep) {
            var x = xScale(dates[i]);
            var text = document.createElementNS(svgNS, 'text');
            text.setAttribute('x', x);
            text.setAttribute('y', H - margin.bottom + 18);
            text.setAttribute('text-anchor', 'middle');
            text.setAttribute('class', 'tchart-axis-label');
            var d = dates[i];
            text.textContent = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
            svg.appendChild(text);
            // Tick
            var tick = document.createElementNS(svgNS, 'line');
            tick.setAttribute('x1', x); tick.setAttribute('x2', x);
            tick.setAttribute('y1', margin.top + chartH); tick.setAttribute('y2', margin.top + chartH + 5);
            tick.setAttribute('class', 'tchart-grid-line');
            svg.appendChild(tick);
        }

        // Area path
        var areaD = 'M' + xScale(dates[0]) + ',' + yScale(0);
        for (var i = 0; i < values.length; i++) {
            areaD += ' L' + xScale(dates[i]) + ',' + yScale(values[i]);
        }
        areaD += ' L' + xScale(dates[dates.length - 1]) + ',' + yScale(0) + ' Z';
        var areaPath = document.createElementNS(svgNS, 'path');
        areaPath.setAttribute('d', areaD);
        areaPath.setAttribute('class', 'tchart-area');
        svg.appendChild(areaPath);

        // Line path
        var lineD = '';
        for (var i = 0; i < values.length; i++) {
            lineD += (i === 0 ? 'M' : ' L') + xScale(dates[i]) + ',' + yScale(values[i]);
        }
        var linePath = document.createElementNS(svgNS, 'path');
        linePath.setAttribute('d', lineD);
        linePath.setAttribute('class', 'tchart-line');
        svg.appendChild(linePath);

        // Dots
        var dotGroup = document.createElementNS(svgNS, 'g');
        // Sample dots to avoid overcrowding (max ~60)
        var dotStep = Math.max(1, Math.floor(values.length / 60));
        for (var i = 0; i < values.length; i += dotStep) {
            var dot = document.createElementNS(svgNS, 'circle');
            dot.setAttribute('cx', xScale(dates[i]));
            dot.setAttribute('cy', yScale(values[i]));
            dot.setAttribute('r', 3);
            dot.setAttribute('class', 'tchart-dot');
            dot.dataset.idx = i;
            dotGroup.appendChild(dot);
        }
        // Always include last point
        if ((values.length - 1) % dotStep !== 0) {
            var dot = document.createElementNS(svgNS, 'circle');
            dot.setAttribute('cx', xScale(dates[values.length - 1]));
            dot.setAttribute('cy', yScale(values[values.length - 1]));
            dot.setAttribute('r', 3);
            dot.setAttribute('class', 'tchart-dot');
            dot.dataset.idx = values.length - 1;
            dotGroup.appendChild(dot);
        }
        svg.appendChild(dotGroup);

        // Crosshair line (hidden by default)
        var crosshair = document.createElementNS(svgNS, 'line');
        crosshair.setAttribute('y1', margin.top);
        crosshair.setAttribute('y2', margin.top + chartH);
        crosshair.setAttribute('class', 'tchart-crosshair');
        crosshair.style.display = 'none';
        svg.appendChild(crosshair);

        // Y axis label
        var yLabel = document.createElementNS(svgNS, 'text');
        yLabel.setAttribute('x', 14);
        yLabel.setAttribute('y', margin.top + chartH / 2);
        yLabel.setAttribute('text-anchor', 'middle');
        yLabel.setAttribute('transform', 'rotate(-90,' + 14 + ',' + (margin.top + chartH / 2) + ')');
        yLabel.setAttribute('class', 'tchart-axis-label');
        yLabel.textContent = metricLabel;
        svg.appendChild(yLabel);

        container.innerHTML = '';
        container.appendChild(svg);

        // Tooltip
        if (!tchartTooltipEl) {
            tchartTooltipEl = document.createElement('div');
            tchartTooltipEl.className = 'tchart-tooltip';
            document.body.appendChild(tchartTooltipEl);
        }

        // Interactions
        svg.addEventListener('mouseover', function(e) {
            var dot = e.target.closest('.tchart-dot');
            if (dot) {
                var idx = parseInt(dot.dataset.idx);
                var snap = snapshots[idx];
                crosshair.setAttribute('x1', dot.getAttribute('cx'));
                crosshair.setAttribute('x2', dot.getAttribute('cx'));
                crosshair.style.display = '';
                tchartTooltipEl.innerHTML =
                    '<div class="tchart-tooltip-title">' + escapeHtml(snap.hash) + '</div>' +
                    '<div class="tchart-tooltip-meta">' +
                    escapeHtml(snap.message.split('\n')[0].slice(0, 80)) + '<br>' +
                    '<strong>' + metricLabel + ': ' + (metricKey === 'complexity' ? (Math.round(snap[metricKey] * 100) / 100) : Math.round(snap[metricKey])) + '</strong><br>' +
                    snap.files + ' files · ' + snap.loc + ' LOC<br>' +
                    escapeHtml(snap.author) + ' · ' + snap.date.slice(0, 10) +
                    '</div>';
                tchartTooltipEl.classList.add('visible');
                // Measured after `visible` (display:block) and after the text is
                // in, so the width is the real one.
                placeCursorTooltip(tchartTooltipEl, e.clientX, e.clientY);
            } else {
                crosshair.style.display = 'none';
                tchartTooltipEl.classList.remove('visible');
            }
        });

        svg.addEventListener('mousemove', function(e) {
            if (tchartTooltipEl.classList.contains('visible')) {
                placeCursorTooltip(tchartTooltipEl, e.clientX, e.clientY);
            }
        });

        svg.addEventListener('mouseleave', function() {
            crosshair.style.display = 'none';
            if (tchartTooltipEl) tchartTooltipEl.classList.remove('visible');
        });
    }

    // ============================================================
    // Exports — "what this view knows how to say" (Interface.md §6)
    //
    // One button per view, one menu whose contents depend on the view. Every
    // producer here is the same shape: build the text the view would show, and
    // hand it to the host, which offers Save… or Copy to clipboard.
    // ============================================================

    /** RFC 4180-ish: quote what needs it, so a path with a comma survives. */
    function csvCell(value) {
        var text = value === null || value === undefined ? '' : String(value);
        return /[",\n\r]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }

    function toCsv(header, rows) {
        var out = [header.map(csvCell).join(',')];
        for (var i = 0; i < rows.length; i++) out.push(rows[i].map(csvCell).join(','));
        return out.join('\n') + '\n';
    }

    function saveText(kind, filename, content) {
        if (!content) return;
        hooks.postMessage({
            type: 'exportText',
            payload: { kind: kind, filename: filename, content: content }
        });
    }

    function exportTreemapCsv() {
        if (!graphData) return;
        var rows = [];
        var nodes = queriedNodes();
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            rows.push([n.id, n.language || '', n.linesOfCode || 0, n.complexity || 0,
                typeof n.cognitive === 'number' ? n.cognitive : '',
                n.fanIn || 0, n.fanOut || 0, n.group || '', n.layer || '']);
        }
        saveText('Treemap cells', 'aura-treemap.csv', toCsv(
            ['path', 'language', 'loc', 'complexity', 'cognitive', 'fan_in', 'fan_out', 'folder', 'layer'],
            rows));
    }

    /**
     * The matrix as Markdown: a 200×200 table is unreadable, so the export is
     * the information the grid carries — who depends on whom — grouped by row.
     */
    function exportDsmMarkdown() {
        if (!dsmSorted.length) return;
        var deps = 0;
        var lines = ['# Dependency structure matrix', '',
            dsmSorted.length + ' files · grouped by ' + dsmGroupBy + ' · sorted by ' + dsmSortBy, ''];
        for (var i = 0; i < dsmSorted.length; i++) {
            var out = [];
            for (var j = 0; j < dsmSorted.length; j++) {
                if (dsmMatrix[i] && dsmMatrix[i][j]) out.push('`' + dsmSorted[j].id + '`');
            }
            if (!out.length) continue;
            deps += out.length;
            lines.push('- **`' + dsmSorted[i].id + '`** → ' + out.join(', '));
        }
        lines.splice(2, 0, dsmSorted.length + ' files · ' + deps + ' dependencies', '');
        saveText('Matrix', 'aura-dsm.md', lines.join('\n') + '\n');
    }

    /** The chord diagram *is* an SVG: serialise it, no rasteriser needed. */
    function exportChordSvg() {
        var svg = document.querySelector('#chord-container svg');
        if (!svg) return;
        var copy = svg.cloneNode(true);
        // The exported file carries no stylesheet, so `.chord-dimmed` means
        // nothing once it leaves the webview: "what you see" has to be done by
        // removing the elements, not by dimming them.
        var stranded = copy.querySelectorAll('.chord-dimmed');
        for (var d = 0; d < stranded.length; d++) {
            if (stranded[d].parentNode) stranded[d].parentNode.removeChild(stranded[d]);
        }
        // A label whose arc is gone would float alone.
        var labels = copy.querySelectorAll('.chord-label');
        for (var l = 0; l < labels.length; l++) {
            var group = labels[l].getAttribute('data-group');
            if (group !== null && !copy.querySelector('.chord-arc[data-group="' + group + '"]')) {
                if (labels[l].parentNode) labels[l].parentNode.removeChild(labels[l]);
            }
        }
        copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        copy.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');
        saveText('Chord diagram', 'aura-chord.svg', new XMLSerializer().serializeToString(copy));
    }

    /**
     * The CSV is read off the render, not recomputed: the render knows the
     * drilled directory, the min-flow threshold and the isolation, and a second
     * implementation of the grouping is exactly how an export ends up saying
     * something the screen does not.
     */
    function exportChordCsv() {
        var st = chordViewState;
        if (!st) return;
        var G = st.groupNames.length;
        var isolated = chordIsolatedGroups.length > 0;
        var rows = [];
        for (var i = 0; i < G; i++) {
            for (var j = 0; j < G; j++) {
                var flow = st.matrix[i][j];
                if (!flow) continue;
                // Same rule as the ribbons: the threshold applies to the pair.
                if (st.matrix[i][j] + st.matrix[j][i] < chordMinFlow) continue;
                if (isolated && !isChordIsolated(i) && !isChordIsolated(j)) continue;
                rows.push([st.groupNames[i], st.groupNames[j], flow]);
            }
        }
        rows.sort(function (a, b) { return b[2] - a[2]; });
        saveText('Chord flows', 'aura-chord-flows.csv', toCsv(['from', 'to', 'dependencies'], rows));
    }

    function exportTimelineCsv() {
        var snapshots = computeTimelineSnapshots();
        if (!snapshots || !snapshots.length) return;
        var rows = [];
        for (var i = 0; i < snapshots.length; i++) {
            var s = snapshots[i];
            rows.push([s.date || '', s.hash || '', s.files || 0, s.loc || 0,
                typeof s.complexity === 'number' ? s.complexity.toFixed(3) : '',
                s.totalComplexity || 0, s.author || '', s.message || '']);
        }
        saveText('Timeline series', 'aura-timeline.csv', toCsv(
            ['date', 'commit', 'files', 'loc', 'avg_complexity', 'total_complexity', 'author', 'message'],
            rows));
    }

    function exportTableCsv() {
        if (!graphData) return;
        // Same rows as the view: a query and the text box narrow the export too.
        var nodes = tableRows();
        var rows = [];
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            var cognitive = fileCognitiveMax(n);
            rows.push([n.id, n.language || '', n.linesOfCode || 0, n.complexity || 0,
                cognitive === null ? '' : cognitive,
                n.fanIn || 0, n.fanOut || 0,
                n.symbols && n.symbols.totalSymbols ? n.symbols.totalSymbols : 0,
                n.group || '', n.layer || '']);
        }
        saveText('File table', 'aura-files.csv', toCsv(
            ['path', 'language', 'loc', 'complexity', 'cognitive_max', 'fan_in', 'fan_out', 'symbols', 'folder', 'layer'],
            rows));
    }

    function exportCouplingCsv() {
        var pairs = cochangeResult && cochangeResult.pairs ? cochangeResult.pairs.slice() : [];
        if (!pairs.length) return;
        pairs.sort(compareCoupling);
        var rows = [];
        for (var i = 0; i < pairs.length; i++) {
            var p = pairs[i];
            rows.push([p.a, p.b, p.cochanges, Number(p.jaccard).toFixed(3),
                (Number(p.support) * 100).toFixed(1) + '%', p.aCommits, p.bCommits]);
        }
        saveText('Co-change pairs', 'aura-cochange.csv', toCsv(
            ['file_a', 'file_b', 'cochanges', 'jaccard', 'support', 'a_commits', 'b_commits'], rows));
    }

    /** Metrics is a dashboard, so the export is the summary it draws. */
    function exportMetricsMarkdown() {
        if (!graphData) return;
        var nodes = queriedNodes();
        var links = graphData.links || [];
        var byLang = {};
        var totalLoc = 0;
        var totalComplexity = 0;
        var deadEnds = 0;
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            var lang = n.language || 'unknown';
            if (!byLang[lang]) byLang[lang] = { files: 0, loc: 0, complexity: 0 };
            byLang[lang].files++;
            byLang[lang].loc += n.linesOfCode || 0;
            byLang[lang].complexity += n.complexity || 0;
            totalLoc += n.linesOfCode || 0;
            totalComplexity += n.complexity || 0;
            if (!(n.fanIn || 0)) deadEnds++;
        }
        var langs = Object.keys(byLang).sort(function (a, b) { return byLang[b].loc - byLang[a].loc; });
        var lines = ['# Repository metrics', '',
            '- **' + nodes.length + '** files · **' + links.length + '** links',
            '- **' + totalLoc + '** lines · **' + totalComplexity + '** complexity',
            '- ' + (nodes.length ? (totalComplexity / nodes.length).toFixed(2) : '0') + ' average complexity per file',
            '- **' + deadEnds + '** files nothing imports',
            '', '| Language | Files | Lines | Complexity |', '|---|---:|---:|---:|'];
        for (var l = 0; l < langs.length; l++) {
            var e = byLang[langs[l]];
            lines.push('| ' + langs[l] + ' | ' + e.files + ' | ' + e.loc + ' | ' + e.complexity + ' |');
        }
        saveText('Metrics summary', 'aura-metrics.md', lines.join('\n') + '\n');
    }

    /** Register what each view can produce. Called once, from init(). */
    function setupExports() {
        if (!window.AuraExportMenu || typeof window.AuraExportMenu.register !== 'function') return;
        var register = window.AuraExportMenu.register;
        register('treemap', [
            { label: '📄 CSV', hint: 'one row per cell, with the metrics behind it', run: exportTreemapCsv },
        ]);
        register('dsm', [
            { label: '📝 Markdown', hint: 'the dependency list the matrix carries', run: exportDsmMarkdown },
        ]);
        register('chord', [
            { label: '🖼️ SVG', hint: 'the diagram itself, vector', run: exportChordSvg },
            { label: '📄 CSV', hint: 'flows between groups', run: exportChordCsv },
        ]);
        register('timeline', [
            { label: '📄 CSV', hint: 'the series, one row per commit', run: exportTimelineCsv },
        ]);
        register('table', [
            { label: '📄 CSV', hint: 'the rows on screen, with their metrics', run: exportTableCsv },
        ]);
        register('coupling', [
            { label: '📄 CSV', hint: 'the pairs, with Jaccard and support', run: exportCouplingCsv },
        ]);
        register('metrics', [
            { label: '📝 Markdown', hint: 'the summary by language', run: exportMetricsMarkdown },
        ]);
    }

    // ============================================================
    // DSM (Dependency Structure Matrix) View
    // ============================================================
    var dsmGroupBy = 'directory';
    var dsmSortBy = 'group';
    var dsmTooltipEl = null;
    // What the interactions read. `#dsm-container` outlives every render, so its
    // listeners are attached once (setupDSM) and look at the last table built
    // here — the rows they point at are recreated on every visit to the tab.
    var dsmSorted = [];
    var dsmMatrix = [];
    var dsmWired = false;

    function setupDSM() {
        var groupSelect = $('#dsm-group-by');
        var sortSelect = $('#dsm-sort');
        if (groupSelect) groupSelect.addEventListener('change', function() {
            dsmGroupBy = this.value;
            renderDSM();
        });
        if (sortSelect) sortSelect.addEventListener('change', function() {
            dsmSortBy = this.value;
            renderDSM();
        });

        // Interactions belong here, not in renderDSM(). The container survives
        // every render, so listeners attached inside it piled up — one more per
        // visit to the tab — and a click opened the file once per copy (2x, 3x,
        // 4x… as you kept coming back). Same handlers, attached once.
        var container = $('#dsm-container');
        if (!container || dsmWired) return;
        dsmWired = true;
        dsmTooltipEl = document.createElement('div');
        dsmTooltipEl.className = 'dsm-tooltip';
        document.body.appendChild(dsmTooltipEl);

        // Hover highlights the row and the column, the tooltip names both ends.
        container.addEventListener('mouseover', function(e) {
            var cell = e.target.closest('.dsm-cell');
            var rowHdr = e.target.closest('.dsm-row-hdr');
            var colHdr = e.target.closest('.dsm-col-hdr');

            // Clear previous highlights
            var prevRows = container.querySelectorAll('.dsm-highlight-row');
            for (var i = 0; i < prevRows.length; i++) prevRows[i].classList.remove('dsm-highlight-row');
            var prevCols = container.querySelectorAll('.dsm-highlight-col');
            for (var i = 0; i < prevCols.length; i++) prevCols[i].classList.remove('dsm-highlight-col');

            if (cell && cell.dataset.row !== undefined) {
                var ri = parseInt(cell.dataset.row);
                var ci = parseInt(cell.dataset.col);
                // Highlight row and column
                var rows = container.querySelectorAll('tr');
                if (rows[ri + 1]) rows[ri + 1].classList.add('dsm-highlight-row');
                // Highlight column cells
                for (var r = 0; r < rows.length; r++) {
                    var cells = rows[r].children;
                    if (cells[ci + 1]) cells[ci + 1].classList.add('dsm-highlight-col');
                }
                // Tooltip
                var srcNode = dsmSorted[ri];
                var tgtNode = dsmSorted[ci];
                var isBidi = dsmMatrix[ci] && dsmMatrix[ci][ri];
                dsmTooltipEl.innerHTML =
                    '<div class="dsm-tooltip-title">' + escapeHtml(srcNode.id) + '</div>' +
                    '<div class="dsm-tooltip-meta">→ depends on → <strong>' + escapeHtml(tgtNode.id) + '</strong>' +
                    (isBidi ? '<br><span style="color:#ff6b6b">↺ Circular dependency</span>' : '') +
                    '</div>';
                dsmTooltipEl.classList.add('visible');
            } else if (rowHdr) {
                var idx = parseInt(rowHdr.dataset.idx);
                var rows = container.querySelectorAll('tr');
                if (rows[idx + 1]) rows[idx + 1].classList.add('dsm-highlight-row');
                var n = dsmSorted[idx];
                dsmTooltipEl.innerHTML =
                    '<div class="dsm-tooltip-title">' + escapeHtml(n.id) + '</div>' +
                    '<div class="dsm-tooltip-meta">Fan-out: ' + (n.fanOut || 0) + ' · Fan-in: ' + (n.fanIn || 0) + '<br>' +
                    'Complexity: ' + (n.complexity || 0) + ' · LOC: ' + (n.linesOfCode || 0) + '</div>';
                dsmTooltipEl.classList.add('visible');
            } else if (colHdr) {
                var idx = parseInt(colHdr.dataset.idx);
                var rows = container.querySelectorAll('tr');
                for (var r = 0; r < rows.length; r++) {
                    var cells = rows[r].children;
                    if (cells[idx + 1]) cells[idx + 1].classList.add('dsm-highlight-col');
                }
                var n = dsmSorted[idx];
                dsmTooltipEl.innerHTML =
                    '<div class="dsm-tooltip-title">' + escapeHtml(n.id) + '</div>' +
                    '<div class="dsm-tooltip-meta">Fan-out: ' + (n.fanOut || 0) + ' · Fan-in: ' + (n.fanIn || 0) + '<br>' +
                    'Complexity: ' + (n.complexity || 0) + ' · LOC: ' + (n.linesOfCode || 0) + '</div>';
                dsmTooltipEl.classList.add('visible');
                placeCursorTooltip(dsmTooltipEl, e.clientX, e.clientY);
            } else {
                dsmTooltipEl.classList.remove('visible');
            }
        });

        container.addEventListener('mousemove', function(e) {
            if (dsmTooltipEl.classList.contains('visible')) {
                placeCursorTooltip(dsmTooltipEl, e.clientX, e.clientY);
            }
        });

        container.addEventListener('mouseleave', function() {
            if (dsmTooltipEl) dsmTooltipEl.classList.remove('visible');
            var prevRows = container.querySelectorAll('.dsm-highlight-row');
            for (var i = 0; i < prevRows.length; i++) prevRows[i].classList.remove('dsm-highlight-row');
            var prevCols = container.querySelectorAll('.dsm-highlight-col');
            for (var i = 0; i < prevCols.length; i++) prevCols[i].classList.remove('dsm-highlight-col');
        });

        // Click selects the file behind the cell (a dep cell and a row header
        // mean the row's file, a column header its own); the editor moved to the
        // right-click menu, so panning across the matrix no longer leaves Aura.
        container.addEventListener('click', function(e) {
            var target = e.target.closest('.dsm-cell-dep, .dsm-row-hdr, .dsm-col-hdr');
            if (!target) return;
            var node = dsmNodeFromEvent(e);
            if (!node) return;
            selectFileInView(target, node.id, container);
            // A dependency cell belongs to its whole row: light the header too.
            if (target.classList.contains('dsm-cell-dep')) {
                var header = target.parentElement ? target.parentElement.querySelector('th') : null;
                if (header) header.classList.add('view-selected');
            }
        });

        container.addEventListener('contextmenu', function(e) {
            var node = dsmNodeFromEvent(e);
            if (!node) return;
            openFileMenu(e, node.id);
        });
    }

    /** The file a Matrix click/right-click is about: dep cell and row header → the row. */
    function dsmNodeFromEvent(e) {
        var target = e.target && e.target.closest ? e.target.closest('.dsm-cell-dep, .dsm-row-hdr, .dsm-col-hdr') : null;
        if (!target) return null;
        var index = target.classList.contains('dsm-cell-dep')
            ? parseInt(target.dataset.row, 10)
            : parseInt(target.dataset.idx, 10);
        return dsmSorted[index] || null;
    }

    function renderDSM() {
        syncCtx();
        var container = $('#dsm-container');
        if (!container || !graphData) return;

        var nodes = queriedNodes();
        var links = graphData.links || [];
        if (nodes.length === 0) {
            container.innerHTML = '<div style="padding:24px;opacity:0.5">No data to display</div>';
            return;
        }

        // Cap at 200 files for performance — take highest fan-in + fan-out
        var MAX = 200;
        var sortedNodes = nodes.slice();
        if (sortedNodes.length > MAX) {
            sortedNodes.sort(function(a, b) { return (b.fanIn + b.fanOut) - (a.fanIn + a.fanOut); });
            sortedNodes = sortedNodes.slice(0, MAX);
        }

        // Build group key for each node
        function groupKey(n) {
            if (dsmGroupBy === 'language') return n.language || 'unknown';
            if (dsmGroupBy === 'layer') return n.layer || 'unlayered';
            if (dsmGroupBy === 'community') {
                var cid = communityMap[n.id];
                if (cid != null && communityNames[cid]) return communityNames[cid].name;
                return 'ungrouped';
            }
            return n.group || '.';
        }

        // Sort nodes
        sortedNodes.sort(function(a, b) {
            if (dsmSortBy === 'group') {
                var ga = groupKey(a), gb = groupKey(b);
                if (ga !== gb) return ga < gb ? -1 : 1;
                return a.id < b.id ? -1 : 1;
            }
            if (dsmSortBy === 'name') return a.id < b.id ? -1 : 1;
            if (dsmSortBy === 'fanIn') return (b.fanIn || 0) - (a.fanIn || 0);
            if (dsmSortBy === 'fanOut') return (b.fanOut || 0) - (a.fanOut || 0);
            return 0;
        });

        // Build id → index map
        var idToIdx = {};
        for (var i = 0; i < sortedNodes.length; i++) {
            idToIdx[sortedNodes[i].id] = i;
        }

        // Architecture violations (V2-20): red cells when the layer view is on.
        var archPairSet = {};
        var archMeta = graphData.meta ? graphData.meta.arch : null;
        if (dsmGroupBy === 'layer' && archMeta) {
            for (var av = 0; av < archMeta.violations.length; av++) {
                var archViolation = archMeta.violations[av];
                archPairSet[archViolation.source + '\u0000' + archViolation.target] = archViolation.baselined ? 'baselined' : 'new';
            }
        }

        // Build adjacency matrix
        var N = sortedNodes.length;
        var matrix = new Array(N);
        for (var i = 0; i < N; i++) {
            matrix[i] = new Uint8Array(N);
        }
        for (var k = 0; k < links.length; k++) {
            var link = links[k];
            var src = typeof link.source === 'object' ? link.source.id : link.source;
            var tgt = typeof link.target === 'object' ? link.target.id : link.target;
            var si = idToIdx[src], ti = idToIdx[tgt];
            if (si !== undefined && ti !== undefined && si !== ti) {
                matrix[si][ti] = 1;
            }
        }

        // Stats
        var depCount = 0;
        for (var i = 0; i < N; i++) for (var j = 0; j < N; j++) depCount += matrix[i][j];
        renderStatus('dsm', N, depCount + ' dependencies' + (nodes.length > MAX ? ' · top ' + MAX + ' shown' : ''));

        // Detect group boundaries for separator lines
        var groupBounds = [];
        var prevGroup = null;
        for (var i = 0; i < N; i++) {
            var gk = groupKey(sortedNodes[i]);
            groupBounds.push(gk !== prevGroup);
            prevGroup = gk;
        }

        // Build HTML table
        var html = '<div class="dsm-wrapper"><table class="dsm-table">';

        // Header row
        html += '<tr><th class="dsm-corner"></th>';
        for (var j = 0; j < N; j++) {
            var n = sortedNodes[j];
            var name = n.name || n.id.split('/').pop();
            var sepCls = groupBounds[j] ? ' dsm-group-sep-col' : '';
            html += '<th class="dsm-col-hdr' + sepCls + '" data-idx="' + j + '" title="' + escapeHtml(n.id) + '"><span>' + escapeHtml(name) + '</span></th>';
        }
        html += '</tr>';

        // Data rows
        for (var i = 0; i < N; i++) {
            var ni = sortedNodes[i];
            var rowName = ni.name || ni.id.split('/').pop();
            var sepRow = groupBounds[i] ? ' dsm-group-sep-row' : '';
            html += '<tr class="' + sepRow + '">';
            html += '<th class="dsm-row-hdr" data-idx="' + i + '" title="' + escapeHtml(ni.id) + '">' + escapeHtml(rowName) + '</th>';

            for (var j = 0; j < N; j++) {
                var sepCls = groupBounds[j] ? ' dsm-group-sep-col' : '';
                if (i === j) {
                    html += '<td class="dsm-cell dsm-cell-diag' + sepCls + '"></td>';
                } else if (matrix[i][j]) {
                    // Check for bidirectional (cycle)
                    var isBidi = matrix[j][i] ? 1 : 0;
                    var archState = archPairSet[sortedNodes[i].id + '\u0000' + sortedNodes[j].id];
                    var color = archState === 'new'
                        ? 'rgba(255,23,68,0.75)'
                        : (archState === 'baselined' ? 'rgba(255,145,0,0.45)' : (isBidi ? 'rgba(255,100,100,0.5)' : 'rgba(88,166,255,0.35)'));
                    html += '<td class="dsm-cell dsm-cell-dep' + (archState ? ' dsm-cell-violation' : '') + sepCls + '" data-row="' + i + '" data-col="' + j + '" style="background:' + color + '">';
                    if (archState === 'new') html += '<span style="font-size:8px;color:#fff">✖</span>';
                    else if (isBidi) html += '<span style="font-size:8px;color:#ff6b6b">↺</span>';
                    html += '</td>';
                } else {
                    html += '<td class="dsm-cell' + sepCls + '"></td>';
                }
            }
            html += '</tr>';
        }
        html += '</table></div>';

        container.innerHTML = html;

        // What setupDSM()'s handlers read: the table is rebuilt on every visit
        // to this tab, the listeners are not.
        dsmSorted = sortedNodes;
        dsmMatrix = matrix;
    }

    // ============================================================
    // Table View
    // ============================================================
    var tableSortCol = 'loc';
    var tableSortAsc = false;
    var tableFilter = '';

    /** Highest cognitive complexity among a file's functions/methods; null when unsupported. */
    function fileCognitiveMax(node) {
        if (typeof node.cognitive === 'number') return node.cognitive;
        if (!node.symbols) return null;
        var lists = [node.symbols.functions || [], node.symbols.methods || []];
        var max = null;
        for (var l = 0; l < lists.length; l++) {
            for (var i = 0; i < lists[l].length; i++) {
                var value = lists[l][i].cognitive;
                if (typeof value === 'number' && (max === null || value > max)) max = value;
            }
        }
        return max;
    }

    /**
     * Search entry point: zoom to the file's directory so its cell exists, then
     * flash the cell. The treemap has no selection, so the highlight *is* the
     * answer — it fades after a couple of seconds.
     */
    function revealTreemapFile(id) {
        var container = $('#treemap-container');
        if (!container || !id) return false;
        var t = String(id).split('/');
        var dir = t.slice(0, t.length - 1).join('/');
        if (dir !== treemapZoomPath) {
            treemapZoomPath = dir;
            treemapRenderedW = 0;
            treemapRenderedH = 0;
            renderTreemap();                 // defers to rAF
        }
        var flash = function () {
            var cells = container.querySelectorAll('.treemap-file');
            var cell = null;
            for (var i = 0; i < cells.length; i++) {
                if (cells[i].dataset.nodeId === id) { cell = cells[i]; break; }
            }
            if (!cell) return false;
            cell.classList.add('treemap-file-hit');
            if (cell.scrollIntoView) cell.scrollIntoView({ block: 'center', inline: 'center' });
            setTimeout(function () { cell.classList.remove('treemap-file-hit'); }, 2500);
            return true;
        };
        if (typeof requestAnimationFrame === 'function') { requestAnimationFrame(flash); return true; }
        return flash();
    }

    /**
     * The nodes this session's query keeps, or all of them when none is applied.
     * Every file-level renderer (and its export) reads its rows here, so a query
     * narrows the view no matter which mode the graph is painting.
     */
    function queriedNodes() {
        var nodes = (graphData && graphData.nodes) || [];
        var qset = activeQuerySet();
        if (!qset) return nodes;
        return nodes.filter(function (n) { return qset.has(n.id); });
    }


    /** The query currently applied, if any (`AuraQueryBar` owns it). */
    function activeQuerySet() {
        try {
            if (!window.AuraQueryBar || !window.AuraQueryBar.state) return null;
            var qs = window.AuraQueryBar.state();
            return (qs && qs.active) ? qs.set : null;
        } catch (_) { return null; }
    }

    /**
     * Counters handed to the shared status bar (`status-bar.js`). The bar owns
     * no state: each render says what it currently shows, the bar renders it.
     * Absent numbers are omitted, never written as 0.
     */
    function statusCounts(shown, note) {
        var expr = (window.AuraQueryBar && window.AuraQueryBar.getExpression)
            ? window.AuraQueryBar.getExpression() : '';
        if (window.AuraStatus && window.AuraStatus.countsFrom) {
            return window.AuraStatus.countsFrom(graphData, shown, note, expr);
        }
        return { shown: shown, total: 0, query: expr, note: note || '' };
    }

    function renderStatus(tab, shown, note) {
        if (window.AuraStatus && window.AuraStatus.render) {
            window.AuraStatus.render(tab, statusCounts(shown, note));
        }
    }

    /**
     * The rows this view shows — the single source of truth for the table *and*
     * its CSV export, so "filter, then export" cannot disagree with "export".
     * A query narrows first (it is the user's explicit selection), then the text
     * box searches inside what is left.
     */
    function tableRows() {
        if (!graphData) return [];
        var filtered = graphData.nodes || [];
        var qset = activeQuerySet();
        if (qset) {
            filtered = filtered.filter(function (n) { return qset.has(n.id); });
        }
        if (tableFilter) {
            var lf = tableFilter.toLowerCase();
            filtered = filtered.filter(function(n) {
                return n.id.toLowerCase().indexOf(lf) !== -1 ||
                       (n.language || '').toLowerCase().indexOf(lf) !== -1 ||
                       (n.group || '').toLowerCase().indexOf(lf) !== -1;
            });
        }
        filtered = filtered.slice();
        filtered.sort(function(a, b) {
            var va, vb;
            switch (tableSortCol) {
                case 'name': va = a.id.toLowerCase(); vb = b.id.toLowerCase(); break;
                case 'language': va = (a.language || '').toLowerCase(); vb = (b.language || '').toLowerCase(); break;
                case 'layer': va = (a.layer || '').toLowerCase(); vb = (b.layer || '').toLowerCase(); break;
                case 'loc': va = a.linesOfCode || 0; vb = b.linesOfCode || 0; break;
                case 'complexity': va = a.complexity || 0; vb = b.complexity || 0; break;
                case 'cognitive': va = fileCognitiveMax(a); vb = fileCognitiveMax(b);
                    va = va === null ? -1 : va; vb = vb === null ? -1 : vb; break;
                case 'fanIn': va = a.fanIn || 0; vb = b.fanIn || 0; break;
                case 'fanOut': va = a.fanOut || 0; vb = b.fanOut || 0; break;
                case 'symbols': va = (a.symbols ? a.symbols.totalSymbols : 0); vb = (b.symbols ? b.symbols.totalSymbols : 0); break;
                case 'group': va = (a.group || '').toLowerCase(); vb = (b.group || '').toLowerCase(); break;
                case 'trend':
                    va = fileTrends[a.id] ? fileTrends[a.id].slopePer30Days : -Infinity;
                    vb = fileTrends[b.id] ? fileTrends[b.id].slopePer30Days : -Infinity;
                    break;
                default: va = a.linesOfCode || 0; vb = b.linesOfCode || 0;
            }
            if (va < vb) return tableSortAsc ? -1 : 1;
            if (va > vb) return tableSortAsc ? 1 : -1;
            return 0;
        });

        return filtered;
    }

    function renderTable() {
        syncCtx();
        var tbody = $('#table-body');
        if (!tbody || !graphData) return;

        var filtered = tableRows();

        // Update sort indicator
        var ths = document.querySelectorAll('.aura-table th');
        for (var i = 0; i < ths.length; i++) {
            ths[i].classList.remove('sorted-asc', 'sorted-desc');
            if (ths[i].dataset.col === tableSortCol) {
                ths[i].classList.add(tableSortAsc ? 'sorted-asc' : 'sorted-desc');
            }
        }

        // Build rows
        var html = '';
        for (var i = 0; i < filtered.length; i++) {
            var n = filtered[i];
            var color = LANGUAGE_COLORS[n.language] || '#888';
            var symCount = n.symbols ? n.symbols.totalSymbols : 0;
            var cognitive = fileCognitiveMax(n);
            var trend = fileTrends[n.id];
            var layerIndex = -1;
            var archMeta = graphData.meta ? graphData.meta.arch : null;
            if (n.layer && archMeta) {
                for (var l = 0; l < archMeta.layers.length; l++) {
                    if (archMeta.layers[l].name === n.layer) { layerIndex = l; break; }
                }
            }
            html += '<tr data-id="' + escapeHtml(n.id) + '"' +
                (selectedNode && selectedNode.id === n.id ? ' class="selected"' : '') + '>' +
                '<td title="' + escapeHtml(n.id) + '">' + escapeHtml(n.id) + '</td>' +
                '<td><span class="lang-dot" style="background:' + color + '"></span>' + escapeHtml(n.language || '—') + '</td>' +
                '<td>' + (n.layer
                    ? '<span class="arch-layer-chip"><span class="arch-layer-dot" style="background:' + (window.layerColor ? layerColor(n.layer, layerIndex) : '#90a4ae') + '"></span>' + escapeHtml(n.layer) + '</span>'
                    : '<span class="arch-muted">—</span>') + '</td>' +
                '<td class="num">' + (n.linesOfCode || 0).toLocaleString() + '</td>' +
                '<td class="num">' + (n.complexity || 0) + '</td>' +
                '<td class="num">' + (cognitive === null ? '—' : cognitive) + '</td>' +
                '<td class="num">' + (n.fanIn || 0) + '</td>' +
                '<td class="num">' + (n.fanOut || 0) + '</td>' +
                '<td class="num">' + symCount + '</td>' +
                '<td>' + escapeHtml(n.group || '—') + '</td>' +
                '<td class="trend-cell" title="' + escapeHtml(window.AuraTrendUI ? AuraTrendUI.tooltip(trend) : '') + '">' +
                    (window.AuraTrendUI ? AuraTrendUI.sparklineHTML(trend, 64, 18) + AuraTrendUI.badgeHTML(trend) : '—') +
                '</td>' +
                '</tr>';
        }
        tbody.innerHTML = html;

        // Click handler — selects the row. Nothing opens: the editor, the 3D
        // graph and the City are behind the right-click menu (see
        // setupTableInteractions), so a click can be used to read the table.
        var rows = tbody.querySelectorAll('tr');
        for (var i = 0; i < rows.length; i++) {
            rows[i].addEventListener('click', (function(row) {
                return function() {
                    var allRows = tbody.querySelectorAll('tr');
                    for (var j = 0; j < allRows.length; j++) allRows[j].classList.remove('selected', 'view-selected');
                    row.classList.add('selected', 'view-selected');
                    // Pre-select so switching to graph tab highlights this node
                    var node = hooks.findNode(row.dataset.id);
                    if (node) { hooks.setSelectedNode(node); selectedNode = node; }
                };
            })(rows[i]));
        }
        renderStatus('table', filtered.length);
    }

    /**
     * Search entry point for the table: select the row and bring it on screen.
     * The table has its own inline filter — drop it rather than answering "not
     * found" when the row is simply filtered out.
     */
    function revealTableFile(id) {
        var tbody = $('#table-body');
        if (!tbody || !id) return false;
        var findRow = function () {
            var rows = tbody.querySelectorAll('tr');
            for (var i = 0; i < rows.length; i++) {
                if (rows[i].dataset.id === id) return rows[i];
            }
            return null;
        };
        var row = findRow();
        if (!row && tableFilter) {
            tableFilter = '';
            var filterInput = $('#table-search');
            if (filterInput) filterInput.value = '';
            renderTable();
            row = findRow();
        }
        if (!row) return false;

        var rows = tbody.querySelectorAll('tr');
        for (var j = 0; j < rows.length; j++) rows[j].classList.remove('selected', 'view-selected');
        row.classList.add('selected', 'view-selected', 'table-hit');
        var node = hooks.findNode(id);
        if (node) { hooks.setSelectedNode(node); selectedNode = node; }
        if (row.scrollIntoView) row.scrollIntoView({ block: 'center' });
        setTimeout(function () { row.classList.remove('table-hit'); }, 2500);
        return true;
    }

    function setupTableInteractions() {
        var ths = document.querySelectorAll('.aura-table th');
        for (var i = 0; i < ths.length; i++) {
            ths[i].addEventListener('click', (function(th) {
                return function() {
                    var col = th.dataset.col;
                    if (tableSortCol === col) {
                        tableSortAsc = !tableSortAsc;
                    } else {
                        tableSortCol = col;
                        tableSortAsc = col === 'name' || col === 'language' || col === 'layer' || col === 'group';
                    }
                    renderTable();
                };
            })(ths[i]));
        }

        var tableSearchInput = $('#table-search');
        if (tableSearchInput) {
            tableSearchInput.addEventListener('input', function() {
                tableFilter = this.value;
                renderTable();
            });
        }

        // Right-click a row → Source / 3D Graph / City. Delegated on the tbody:
        // the rows are rebuilt by every render, the tbody is not, and this runs
        // once at boot (a listener added inside renderTable would stack up).
        var tbody = $('#table-body');
        if (tbody) {
            tbody.addEventListener('contextmenu', function(e) {
                var row = e.target && e.target.closest ? e.target.closest('tr[data-id]') : null;
                if (!row) return;
                var allRows = tbody.querySelectorAll('tr');
                for (var j = 0; j < allRows.length; j++) allRows[j].classList.remove('selected', 'view-selected');
                row.classList.add('selected', 'view-selected');
                var node = hooks.findNode(row.dataset.id);
                if (node) { hooks.setSelectedNode(node); selectedNode = node; }
                openFileMenu(e, row.dataset.id);
            });
        }
    }

    // ============================================================
    // Module surface
    // ============================================================
    function init(injected) {
        hooks = injected || {};
        setupExports();
    }

    /**
     * Show one file in another view. Every "Open in…" entry goes through here,
     * so the target views do not each grow their own jump protocol.
     */
    function openIn(target, id) {
        if (!target || !id) return false;
        var tab = document.querySelector('.tab-btn[data-tab="' + target + '"]');
        if (!tab) return false;
        tab.click();
        if (target === 'graph') {
            window.dispatchEvent(new MessageEvent('message', {
                data: { type: 'focusNode', payload: { nodeId: id, reveal: true } },
            }));
            return true;
        }
        if (target === 'city' && window.AuraCityView) return window.AuraCityView.showFile(id);
        if (target === 'treemap') return revealTreemapFile(id);
        return true;
    }

    window.AuraViews = {
        init: init,
        open: openIn,
        /** Right-click menu for one file — Risk uses it from its own module. */
        fileMenu: openFileMenu,
        selectFile: selectFileInView,
        // Tab renderers — called by switchTab()
        renderMetrics: renderMetrics,
        renderCoupling: renderCoupling,
        renderTreemap: renderTreemap,
        renderChord: renderChord,
        renderTimelineChart: renderTimelineChart,
        renderDSM: renderDSM,
        renderTable: renderTable,
        exportTableCsv: exportTableCsv,
        revealTableFile: revealTableFile,
        revealTreemapFile: revealTreemapFile,
        // Control wiring — called once by setupTabs()
        setupTreemap: setupTreemap,
        setupChord: setupChord,
        setupDSM: setupDSM,
        setupTimelineChart: setupTimelineChart,
        setupTableInteractions: setupTableInteractions,
        setupCoupling: setupCoupling,
        // Shared with the Risk dashboard / time-travel invalidation
        computeTimelineSnapshots: computeTimelineSnapshots,
        invalidateTimelineSnapshots: function () { tchartCachedSnapshots = null; }
    };
})();
