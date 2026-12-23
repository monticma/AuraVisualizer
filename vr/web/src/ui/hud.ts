import type { ColorMode, HotspotDTO, MetaResponse, ViewMode } from '../../../shared/types.ts';
import type { CityColour, CityGranularity } from '../city/city-model.ts';
import { languageColor } from '../palette.ts';

export interface HudHandlers {
  onView: (view: ViewMode) => void;
  onCityColour: (colour: CityColour) => void;
  onCityGranularity: (granularity: CityGranularity) => void;
  onCityNames: (on: boolean) => void;
  onCityRanks: (on: boolean) => void;
  onCityScope: (scope: string) => void;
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
  cityColour?: CityColour;
  cityGranularity?: CityGranularity;
  cityNames?: boolean;
  cityRanks?: boolean;
  cityScope?: string;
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

/** What the active City colour channel encodes, one line (the webview's legend). */
const CITY_LEGENDS: Record<CityColour, string> = {
  height:
    'Hauteur = complexité cognitive (5 paliers), empreinte = lignes. Rouge = la bande des plus hauts (5 %, 3..20). Non-code grisés.',
  risk: 'Score de risque (90 jours) : vert faible, ambre moyen, rouge élevé ; gris = non évalué.',
  language: 'Langage du fichier, palette de la webview.',
  layer: "Couche d'architecture lue dans .aura/arch-rules.json (gris bleuté = hors couche).",
  district: 'Quartier (dossier) : une teinte par quartier.',
};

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
      <div class="hud-label">Quartier</div>
      <div class="crumbs" data-role="city-scope"></div>
    </section>

    <section class="hud-section" data-view="city">
      <div class="hud-label">Couleur</div>
      <select data-role="city-color" title="Canal de couleur des immeubles, comme la webview">
        <option value="height" selected>Hauteur (complexité cognitive)</option>
        <option value="risk">Risque</option>
        <option value="language">Langage</option>
        <option value="layer">Couche d'architecture</option>
        <option value="district">Quartier</option>
      </select>
      <div data-role="city-ramp">
        <div class="ramp" aria-hidden="true"></div>
        <div class="ramp-scale"><span>simple</span><span>rouge = plus hauts</span><span>complexe</span></div>
      </div>
      <div class="hud-note" data-role="city-legend"></div>
    </section>

    <section class="hud-section" data-view="city">
      <div class="hud-label">Granularité</div>
      <select data-role="city-granularity" title="Un immeuble par fichier, ou un immeuble par fonction">
        <option value="files" selected>Fichiers</option>
        <option value="functions">Fonctions (un immeuble par fonction)</option>
      </select>
    </section>

    <section class="hud-section" data-view="city">
      <div class="hud-label">Étiquettes</div>
      <label class="type">
        <input type="checkbox" data-role="city-names" checked>
        <span class="type-name">Noms des quartiers</span>
      </label>
      <label class="type">
        <input type="checkbox" data-role="city-ranks" checked>
        <span class="type-name">Badges de rang</span>
      </label>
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

  const cityColour = root.querySelector<HTMLSelectElement>('[data-role="city-color"]');
  cityColour?.addEventListener('change', () =>
    handlers.onCityColour(cityColour.value as CityColour),
  );

  const cityGranularity = root.querySelector<HTMLSelectElement>('[data-role="city-granularity"]');
  cityGranularity?.addEventListener('change', () =>
    handlers.onCityGranularity(cityGranularity.value as CityGranularity),
  );

  const cityNames = root.querySelector<HTMLInputElement>('[data-role="city-names"]');
  cityNames?.addEventListener('change', () => handlers.onCityNames(cityNames.checked));

  const cityRanks = root.querySelector<HTMLInputElement>('[data-role="city-ranks"]');
  cityRanks?.addEventListener('change', () => handlers.onCityRanks(cityRanks.checked));

  const scopeEl = root.querySelector<HTMLElement>('[data-role="city-scope"]');
  const legendEl = root.querySelector<HTMLElement>('[data-role="city-legend"]');
  const rampEl = root.querySelector<HTMLElement>('[data-role="city-ramp"]');

  function renderScope(scope: string): void {
    if (!scopeEl) return;
    const segments = scope ? scope.split('/') : [];
    const parts: string[] = [
      `<button type="button" class="crumb${segments.length === 0 ? ' current' : ''}" data-city-scope="">Tous</button>`,
    ];
    let prefix = '';
    segments.forEach((segment, index) => {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      const last = index === segments.length - 1;
      parts.push('<span class="crumb-sep">›</span>');
      parts.push(
        `<button type="button" class="crumb${last ? ' current' : ''}" data-city-scope="${escapeHtml(prefix)}" title="${escapeHtml(prefix)}">${escapeHtml(segment)}</button>`,
      );
    });
    scopeEl.innerHTML = parts.join('');
    for (const button of scopeEl.querySelectorAll<HTMLButtonElement>('[data-city-scope]')) {
      button.addEventListener('click', () => handlers.onCityScope(button.dataset.cityScope ?? ''));
    }
  }

  function applyLegend(colour: CityColour): void {
    if (legendEl) legendEl.textContent = CITY_LEGENDS[colour] ?? CITY_LEGENDS.height;
    if (rampEl) rampEl.hidden = colour !== 'height';
  }

  renderScope('');
  applyLegend('height');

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
      if (view.cityColour && cityColour) {
        cityColour.value = view.cityColour;
        applyLegend(view.cityColour);
      }
      if (view.cityGranularity && cityGranularity) cityGranularity.value = view.cityGranularity;
      if (view.cityNames !== undefined && cityNames) cityNames.checked = view.cityNames;
      if (view.cityRanks !== undefined && cityRanks) cityRanks.checked = view.cityRanks;
      if (view.cityScope !== undefined) renderScope(view.cityScope);
      if (view.colorMode && color) color.value = view.colorMode;
      if (view.nodeSize !== undefined && size) size.value = String(view.nodeSize);
      if (view.repulsion !== undefined && repulsion) repulsion.value = String(view.repulsion);
      if (view.confidence !== undefined && confidence) {
        confidence.value = String(view.confidence);
      }
    },
  };
}
