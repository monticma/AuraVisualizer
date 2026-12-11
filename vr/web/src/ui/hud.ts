import type {
  HotspotDTO,
  LayoutMetric,
  LayoutMode,
  MetaResponse,
} from '../../../shared/types.ts';
import { languageColor } from '../palette.ts';

export interface HudHandlers {
  onMode: (mode: LayoutMode) => void;
  onMetric: (metric: LayoutMetric) => void;
  onSpread: (value: number) => void;
  onTypes: (types: Set<string>) => void;
  onConfidence: (value: number) => void;
  onSearch: (query: string) => void;
  onHotspot: (id: string) => void;
}

export interface HudView {
  mode?: LayoutMode;
  metric?: LayoutMetric;
  spread?: number;
  confidence?: number;
}

export interface Hud {
  setBusy: (busy: boolean) => void;
  setSelection: (id: string | null) => void;
  /** Mirrors a change made elsewhere (the wrist menu in VR) back into the 2D controls. */
  setView: (view: HudView) => void;
}

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

const formatCount = (value: number): string => value.toLocaleString('fr-FR');

export function createHud(
  root: HTMLElement,
  meta: MetaResponse,
  hotspots: HotspotDTO[],
  handlers: HudHandlers,
): Hud {
  const enabledTypes = new Set(
    meta.edgeTypes.filter((entry) => entry.type !== 'doc-reference').map((entry) => entry.type),
  );

  const analysed = meta.analyzedAt ? new Date(meta.analyzedAt).toLocaleDateString('fr-FR') : '—';

  root.innerHTML = `
    <div class="hud-head">
      <div class="hud-brand">AuraVR</div>
      <div class="hud-project">${escapeHtml(meta.projectName)}</div>
      <div class="hud-sub">${formatCount(meta.counts.files)} fichiers · ${formatCount(meta.counts.edges)} arêtes · ${analysed}</div>
      <div class="hud-rev">${escapeHtml(meta.revision.slice(0, 12))}</div>
    </div>

    <section class="hud-section">
      <div class="hud-label">Vue</div>
      <div class="seg" data-role="mode">
        <button type="button" data-mode="relief" class="on">Relief</button>
        <button type="button" data-mode="constellation">Constellation</button>
      </div>
    </section>

    <section class="hud-section">
      <div class="hud-label">Hauteur</div>
      <select data-role="metric">
        <option value="complexity">Complexité</option>
        <option value="cognitive">Complexité cognitive</option>
        <option value="lines">Lignes</option>
      </select>
    </section>

    <section class="hud-section">
      <div class="hud-label">Espacement</div>
      <select data-role="spread" title="Rayon des nœuds : plus il est grand, plus les fichiers respirent">
        <option value="0.7">très serré · ×0,7</option>
        <option value="0.85">serré · ×0,85</option>
        <option value="1" selected>normal · ×1</option>
        <option value="1.25">aéré · ×1,25</option>
        <option value="1.5">large · ×1,5</option>
        <option value="2">très large · ×2</option>
      </select>
    </section>

    <section class="hud-section">
      <div class="hud-label">Arêtes</div>
      <div class="types">
        ${meta.edgeTypes
          .map(
            (entry) => `
          <label class="type">
            <input type="checkbox" value="${escapeHtml(entry.type)}" ${enabledTypes.has(entry.type) ? 'checked' : ''}>
            <span class="type-name">${escapeHtml(entry.type)}</span>
            <span class="type-count">${formatCount(entry.count)}</span>
          </label>`,
          )
          .join('')}
      </div>
      <label class="hud-row">
        <span>Confiance</span>
        <select data-role="confidence">
          <option value="0">toutes</option>
          <option value="0.5">≥ 0.5</option>
          <option value="0.6">≥ 0.6</option>
          <option value="0.8">≥ 0.8</option>
          <option value="0.9">≥ 0.9</option>
          <option value="1">exactes</option>
        </select>
      </label>
    </section>

    <section class="hud-section">
      <div class="hud-label">Langages</div>
      <div class="legend">
        ${meta.languages
          .slice(0, 10)
          .map(
            (entry) => `
          <span class="chip">
            <i style="background:${languageColor(entry.language)}"></i>${escapeHtml(entry.language)}
            <b>${formatCount(entry.count)}</b>
          </span>`,
          )
          .join('')}
      </div>
    </section>

    <section class="hud-section">
      <div class="hud-label">Recherche</div>
      <form data-role="search" autocomplete="off">
        <input type="search" placeholder="nom de fichier ou chemin…" aria-label="Rechercher un nœud">
      </form>
    </section>

    <section class="hud-section">
      <div class="hud-label">Points chauds</div>
      <ol class="hotspots">
        ${hotspots
          .map(
            (entry) => `
          <li>
            <button type="button" data-hotspot="${escapeHtml(entry.id)}">
              <span class="hot-name">${escapeHtml(entry.name)}</span>
              <span class="hot-meta">fan-in ${entry.fanIn} · cx ${entry.complexity}</span>
            </button>
          </li>`,
          )
          .join('')}
      </ol>
    </section>
  `;

  const modeButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-mode]')];
  for (const button of modeButtons) {
    button.addEventListener('click', () => {
      for (const other of modeButtons) other.classList.toggle('on', other === button);
      handlers.onMode(button.dataset.mode as LayoutMode);
    });
  }

  const metric = root.querySelector<HTMLSelectElement>('[data-role="metric"]');
  metric?.addEventListener('change', () => handlers.onMetric(metric.value as LayoutMetric));

  const spread = root.querySelector<HTMLSelectElement>('[data-role="spread"]');
  spread?.addEventListener('change', () =>
    handlers.onSpread(Number.parseFloat(spread.value) || 1),
  );

  const confidence = root.querySelector<HTMLSelectElement>('[data-role="confidence"]');
  confidence?.addEventListener('change', () =>
    handlers.onConfidence(Number.parseFloat(confidence.value) || 0),
  );

  const checkboxes = [...root.querySelectorAll<HTMLInputElement>('.types input[type="checkbox"]')];
  for (const box of checkboxes) {
    box.addEventListener('change', () => {
      const selected = new Set(
        checkboxes.filter((entry) => entry.checked).map((entry) => entry.value),
      );
      handlers.onTypes(selected);
    });
  }

  const search = root.querySelector<HTMLFormElement>('[data-role="search"]');
  search?.addEventListener('submit', (event) => {
    event.preventDefault();
    const input = search.querySelector('input');
    if (input && input.value.trim()) handlers.onSearch(input.value.trim());
  });

  for (const button of root.querySelectorAll<HTMLButtonElement>('[data-hotspot]')) {
    button.addEventListener('click', () => handlers.onHotspot(button.dataset.hotspot ?? ''));
  }

  return {
    setBusy(busy: boolean) {
      root.classList.toggle('busy', busy);
    },
    setSelection(id: string | null) {
      for (const button of root.querySelectorAll<HTMLButtonElement>('[data-hotspot]')) {
        button.classList.toggle('on', button.dataset.hotspot === id);
      }
    },
    setView(view: HudView) {
      if (view.mode) {
        for (const button of modeButtons) {
          button.classList.toggle('on', button.dataset.mode === view.mode);
        }
      }
      if (view.metric && metric) metric.value = view.metric;
      if (view.spread !== undefined && spread) spread.value = String(view.spread);
      if (view.confidence !== undefined && confidence) {
        confidence.value = String(view.confidence);
      }
    },
  };
}
