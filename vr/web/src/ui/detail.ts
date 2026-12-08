import type { ConnectionDTO, FileDetailResponse } from '../../../shared/types.ts';
import { languageColor } from '../palette.ts';

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );

const metric = (label: string, value: string | number | null): string => `
  <div class="metric">
    <span>${label}</span>
    <b>${value === null || value === '' ? '—' : escapeHtml(String(value))}</b>
  </div>`;

function connectionList(title: string, entries: ConnectionDTO[]): string {
  if (entries.length === 0) return '';
  const top = entries.slice(0, 6);
  return `
    <div class="detail-block">
      <div class="detail-label">${title} <b>${entries.length}</b></div>
      <ul class="connections">
        ${top
          .map(
            (entry) => `
          <li title="${escapeHtml(entry.id)}">
            <span class="conn-name">${escapeHtml(entry.name)}</span>
            <span class="conn-type">${escapeHtml(entry.type)}</span>
            <span class="conn-conf">${entry.confidence.toFixed(1)}</span>
          </li>`,
          )
          .join('')}
      </ul>
      ${entries.length > top.length ? `<div class="detail-more">+${entries.length - top.length} autres</div>` : ''}
    </div>`;
}

export function showDetail(root: HTMLElement, detail: FileDetailResponse | null): void {
  if (!detail) {
    root.hidden = true;
    root.innerHTML = '';
    return;
  }
  const node = detail.node;
  const symbols = detail.symbols.slice(0, 10);

  root.hidden = false;
  root.innerHTML = `
    <header class="detail-head">
      <div>
        <div class="detail-title">${escapeHtml(node.name)}</div>
        <div class="detail-path">${escapeHtml(node.id)}</div>
      </div>
      <button type="button" class="detail-close" data-close aria-label="Fermer">×</button>
    </header>

    <div class="detail-tags">
      <span class="chip"><i style="background:${languageColor(node.language)}"></i>${escapeHtml(node.language)}</span>
      <span class="chip">${escapeHtml(node.group || 'racine')}</span>
      ${detail.cycles.length > 0 ? `<span class="chip danger">${detail.cycles.length} cycle(s)</span>` : ''}
      ${detail.deadSymbols > 0 ? `<span class="chip warn">${detail.deadSymbols} mort(s)</span>` : ''}
    </div>

    <div class="metrics">
      ${metric('lignes', node.lines)}
      ${metric('complexité', node.complexity)}
      ${metric('cognitive', node.cognitive)}
      ${metric('fan-in', node.fanIn)}
      ${metric('fan-out', node.fanOut)}
      ${metric('pagerank', node.pagerank === null ? null : node.pagerank.toFixed(3))}
    </div>

    ${
      symbols.length > 0
        ? `<div class="detail-block">
            <div class="detail-label">Symboles <b>${detail.symbols.length}</b></div>
            <ul class="symbols">
              ${symbols
                .map(
                  (symbol) => `
                <li class="${symbol.isDead ? 'dead' : ''}">
                  <span class="sym-name">${escapeHtml(symbol.name)}</span>
                  <span class="sym-kind">${escapeHtml(symbol.kind)}</span>
                  <span class="sym-line">L${symbol.line}</span>
                </li>`,
                )
                .join('')}
            </ul>
            ${detail.symbols.length > symbols.length ? `<div class="detail-more">+${detail.symbols.length - symbols.length} autres</div>` : ''}
          </div>`
        : ''
    }

    ${connectionList('Sortantes', detail.outbound)}
    ${connectionList('Entrantes', detail.inbound)}

    ${
      detail.cochange.length > 0
        ? `<div class="detail-block">
            <div class="detail-label">Co-change</div>
            <ul class="connections">
              ${detail.cochange
                .map(
                  (entry) => `
                <li title="${escapeHtml(entry.id)}">
                  <span class="conn-name">${escapeHtml(entry.id.split('/').pop() ?? entry.id)}</span>
                  <span class="conn-type">${entry.cochanges} commits</span>
                  <span class="conn-conf">${entry.jaccard.toFixed(2)}</span>
                </li>`,
                )
                .join('')}
            </ul>
          </div>`
        : ''
    }
  `;

  root.querySelector('[data-close]')?.addEventListener('click', () => {
    root.hidden = true;
    root.dispatchEvent(new CustomEvent('detail-close'));
  });
}
