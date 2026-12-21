import type { ColorMode, HotspotDTO, MetaResponse, ViewMode } from '../../../shared/types.ts';
import { languageColor } from '../palette.ts';

export interface HudHandlers {
  onView: (view: ViewMode) => void;
  onColorMode: (mode: ColorMode) => void;
  onNodeSize: (value: number) => void;
  onRepulsion: (value: number) => void;
  onTypes: (types: Set<string>) => void;
  onConfidence: (value: number) => void;
  onSearch: (query: string) => void;
  onHotspot: (id: string) => void;
}

export interface HudView {
  view?: ViewMode;
  colorMode?: ColorMode;
  nodeSize?: number;
  repulsion?: number;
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
      <div class="seg" data-role="view">
        <button type="button" data-view-mode="cloud" class="on" title="Nuage de nœuds — le rendu d'origine">Nuage</button>
        <button type="button" data-view-mode="city" title="City : un immeuble par fichier, quartiers = dossiers">City</button>
      </div>
    </section>

    <section class="hud-section" data-view="city">
      <div class="hud-label">City</div>
      <div class="hud-note">Hauteur = complexité cognitive, empreinte = lignes, quartiers = dossiers. Les fichiers non-code sont grisés.</div>
      <div class="ramp" aria-hidden="true"></div>
      <div class="ramp-scale"><span>simple</span><span>rouge = plus hauts</span><span>complexe</span></div>
    </section>

    <section class="hud-section" data-view="cloud">
      <div class="hud-label">Couleur</div>
      <select data-role="color" title="Coloration des nœuds, comme le sélecteur de la webview">
        <option value="community" selected>Communautés</option>
        <option value="language">Langage</option>
      </select>
    </section>

    <section class="hud-section" data-view="cloud">
      <div class="hud-label">Taille des nœuds</div>
      <select data-role="size" title="Grosseur des sphères, sans toucher aux distances">
        <option value="0.5">minuscules · ×0,5</option>
        <option value="0.6">très petits · ×0,6</option>
        <option value="0.7">petits · ×0,7</option>
        <option value="0.8">réduits · ×0,8</option>
        <option value="0.9">presque · ×0,9</option>
        <option value="1" selected>normaux · ×1</option>
      </select>
    </section>

    <section class="hud-section" data-view="cloud">
      <div class="hud-label">Répulsion</div>
      <select data-role="repulsion" title="Écartement réel des nœuds : étire le graphe sans grossir les sphères">
        <option value="0.6">tassé · ×0,6</option>
        <option value="0.8">dense · ×0,8</option>
        <option value="1" selected>normal · ×1</option>
        <option value="1.3">aéré · ×1,3</option>
        <option value="1.6">large · ×1,6</option>
        <option value="2">très large · ×2</option>
        <option value="2.5">immense · ×2,5</option>
        <option value="3">maximum · ×3</option>
      </select>
    </section>

    <section class="hud-section" data-view="cloud">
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

    <section class="hud-section" data-view="cloud">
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

  const viewButtons = [...root.querySelectorAll<HTMLButtonElement>('[data-view-mode]')];
  for (const button of viewButtons) {
    button.addEventListener('click', () => handlers.onView(button.dataset.viewMode as ViewMode));
  }

  const color = root.querySelector<HTMLSelectElement>('[data-role="color"]');
  color?.addEventListener('change', () => handlers.onColorMode(color.value as ColorMode));

  const size = root.querySelector<HTMLSelectElement>('[data-role="size"]');
  size?.addEventListener('change', () =>
    handlers.onNodeSize(Number.parseFloat(size.value) || 1),
  );

  const repulsion = root.querySelector<HTMLSelectElement>('[data-role="repulsion"]');
  repulsion?.addEventListener('change', () =>
    handlers.onRepulsion(Number.parseFloat(repulsion.value) || 1),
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
      if (view.view) {
        root.classList.toggle('view-city', view.view === 'city');
        for (const button of viewButtons) {
          button.classList.toggle('on', button.dataset.viewMode === view.view);
        }
      }
      if (view.colorMode && color) color.value = view.colorMode;
      if (view.nodeSize !== undefined && size) size.value = String(view.nodeSize);
      if (view.repulsion !== undefined && repulsion) repulsion.value = String(view.repulsion);
      if (view.confidence !== undefined && confidence) {
        confidence.value = String(view.confidence);
      }
    },
  };
}
