/**
 * hover-tip.js — one placement rule for every tooltip that follows the cursor.
 *
 * A bubble is `position: fixed` and placed at the pointer. Left alone, it
 * leaves the panel as soon as the point is near an edge — and in these views the
 * edge is where the interesting things are: the newest cells of a Treemap, the
 * last commits of a timeline, the rightmost column of a DSM, the node under the
 * mouse when it is already at the border of the 3D graph.
 *
 * Two steps, in this order:
 *   1. **flip** to the other side of the cursor when that keeps the bubble
 *      whole — a tooltip read from the right side of the pointer is still a
 *      tooltip, one flattened against the border is not;
 *   2. **clamp** on both axes, so a bubble wider than the panel never runs off
 *      the left edge either.
 *
 * `el` must be visible (display: block) and filled before the call: the size is
 * measured, not guessed.
 */
(function () {
    'use strict';

    var PAD = 8;   // keep this much air between the bubble and the panel edge
    var GAP = 14;  // distance from the pointer

    function place(el, x, y) {
        if (!el) return;
        // No `if (w)`: an unmeasurable bubble (still hidden, empty) would then
        // skip the clamp entirely. Treated as zero-width, it is clamped to the
        // panel edge instead of running off it.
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

    window.AuraHoverTip = { place: place };
})();
