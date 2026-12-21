import { createRequire } from 'node:module';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';
import type {
  CochangeDTO,
  ConnectionDTO,
  CycleDTO,
  EdgeTypeCount,
  FileDetailResponse,
  GraphResponse,
  HotspotDTO,
  LanguageCount,
  LinkDTO,
  MetaResponse,
  NodeDTO,
  SearchHit,
  SymbolDTO,
} from '../shared/types.ts';
import { detectCommunities } from './communities.ts';

const require = createRequire(import.meta.url);

let sqlPromise: Promise<SqlJsStatic> | null = null;

function loadSql(): Promise<SqlJsStatic> {
  sqlPromise ??= initSqlJs({
    locateFile: (file) => path.join(path.dirname(require.resolve('sql.js')), file),
  });
  return sqlPromise;
}

export const DEFAULT_EXCLUDED_TYPES = ['doc-reference'];

type Row = Record<string, unknown>;

const num = (value: unknown, fallback = 0): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const nullableNum = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value);

const str = (value: unknown, fallback = ''): string =>
  value === null || value === undefined ? fallback : String(value);

export interface Capabilities {
  tables: string[];
  nodeColumns: string[];
  symbolColumns: string[];
}

export class SnapshotDb {
  readonly dbPath: string;
  private db: Database;
  private signature: string;
  private caps: Capabilities;
  private cache: { nodes: NodeDTO[]; links: LinkDTO[]; byId: Map<string, NodeDTO> } | null = null;

  private SQL: SqlJsStatic;

  private constructor(
    SQL: SqlJsStatic,
    db: Database,
    dbPath: string,
    signature: string,
    caps: Capabilities,
  ) {
    this.SQL = SQL;
    this.db = db;
    this.dbPath = dbPath;
    this.signature = signature;
    this.caps = caps;
  }

  static async open(dbPath: string): Promise<SnapshotDb> {
    const SQL = await loadSql();
    const absolute = path.resolve(dbPath);
    const stat = statSync(absolute);
    const db = new SQL.Database(readFileSync(absolute));
    const caps = readCapabilities(db);
    return new SnapshotDb(SQL, db, absolute, `${stat.mtimeMs}:${stat.size}`, caps);
  }

  /** Reloads the snapshot when the file changed. Cheap enough to call per request. */
  refresh(): boolean {
    let stat;
    try {
      stat = statSync(this.dbPath);
    } catch {
      return false;
    }
    const signature = `${stat.mtimeMs}:${stat.size}`;
    if (signature === this.signature) return false;
    const next = new this.SQL.Database(readFileSync(this.dbPath));
    this.db.close();
    this.db = next;
    this.signature = signature;
    this.caps = readCapabilities(next);
    this.cache = null;
    return true;
  }

  /** True when the file on disk no longer matches the loaded snapshot. Cheap: stat only. */
  isStale(): boolean {
    try {
      const stat = statSync(this.dbPath);
      return `${stat.mtimeMs}:${stat.size}` !== this.signature;
    } catch {
      return false;
    }
  }

  get tables(): string[] {
    return this.caps.tables;
  }

  close(): void {
    this.db.close();
  }

  hasTable(name: string): boolean {
    return this.caps.tables.includes(name);
  }

  private hasColumn(table: 'nodes' | 'symbols', column: string): boolean {
    const columns = table === 'nodes' ? this.caps.nodeColumns : this.caps.symbolColumns;
    return columns.includes(column);
  }

  private all(sql: string, params: SqlValue[] = []): Row[] {
    const statement = this.db.prepare(sql);
    try {
      if (params.length > 0) statement.bind(params);
      const rows: Row[] = [];
      while (statement.step()) rows.push(statement.getAsObject() as Row);
      return rows;
    } finally {
      statement.free();
    }
  }

  private one(sql: string, params: SqlValue[] = []): Row | undefined {
    return this.all(sql, params)[0];
  }

  private count(table: string): number {
    if (!this.hasTable(table)) return 0;
    return num(this.one(`select count(*) as n from ${table}`)?.n);
  }

  private metaMap(): Record<string, string> {
    if (!this.hasTable('meta')) return {};
    const map: Record<string, string> = {};
    for (const row of this.all('select key, value from meta')) {
      map[str(row.key)] = str(row.value);
    }
    return map;
  }

  revision(): string {
    const meta = this.metaMap();
    return (
      meta.fingerprint ||
      `${meta.projectName ?? 'project'}|${meta.analyzedAt ?? ''}|${meta.totalFiles ?? '0'}`
    );
  }

  meta(): MetaResponse {
    const meta = this.metaMap();
    const edgeTypes: EdgeTypeCount[] = this.hasTable('edges')
      ? this.all('select type, count(*) as n from edges group by 1 order by n desc').map((row) => ({
          type: str(row.type),
          count: num(row.n),
        }))
      : [];
    const languages: LanguageCount[] = this.hasTable('nodes')
      ? this.all('select language, count(*) as n from nodes group by 1 order by n desc').map((row) => ({
          language: str(row.language),
          count: num(row.n),
        }))
      : [];
    const groups = this.hasTable('nodes')
      ? this.all('select distinct group_name as g from nodes order by g').map((row) => str(row.g))
      : [];

    const cycles = this.hasTable('cycles')
      ? num(this.one('select count(distinct cycle_id) as n from cycles')?.n)
      : 0;

    return {
      projectName: meta.projectName ?? 'unknown',
      analyzedAt: meta.analyzedAt ?? null,
      revision: this.revision(),
      counts: {
        files: this.count('nodes'),
        edges: this.count('edges'),
        symbols: this.count('symbols'),
        calls: this.count('function_calls'),
        cycles,
        cochange: this.count('cochange_pairs'),
      },
      languages,
      groups,
      edgeTypes,
      capabilities: { tables: this.caps.tables, nodeColumns: this.caps.nodeColumns },
    };
  }

  private nodeSelect(): string {
    const optional = (column: string) =>
      this.hasColumn('nodes', column) ? column : `null as ${column}`;
    return [
      'id',
      'name',
      'language',
      'group_name',
      'size',
      'lines',
      'complexity',
      optional('cognitive'),
      optional('pagerank'),
      'fan_in',
      'fan_out',
    ].join(', ');
  }

  private toNode(row: Row): NodeDTO {
    return {
      id: str(row.id),
      name: str(row.name),
      language: str(row.language),
      group: str(row.group_name),
      size: num(row.size),
      lines: num(row.lines),
      complexity: num(row.complexity),
      cognitive: nullableNum(row.cognitive),
      pagerank: nullableNum(row.pagerank),
      fanIn: num(row.fan_in),
      fanOut: num(row.fan_out),
    };
  }

  /** Parsed node/link tables, kept in memory until the snapshot is reloaded. */
  private data(): { nodes: NodeDTO[]; links: LinkDTO[]; byId: Map<string, NodeDTO> } {
    if (this.cache) return this.cache;
    const nodes = this.hasTable('nodes')
      ? this.all(`select ${this.nodeSelect()} from nodes`).map((row) => this.toNode(row))
      : [];
    const links: LinkDTO[] = this.hasTable('edges')
      ? this.all('select source, target, type, confidence from edges').map((row) => ({
          source: str(row.source),
          target: str(row.target),
          type: str(row.type),
          confidence: num(row.confidence, 1),
        }))
      : [];
    // Communities are computed once per snapshot from the code-only graph, exactly like
    // the VS Code panel does, and attached to the nodes so both views colour the same
    // clusters.
    const communities = detectCommunities(
      nodes.map((node) => ({ id: node.id, language: node.language })),
      links.map((link) => ({ source: link.source, target: link.target, type: link.type })),
    );
    for (const node of nodes) {
      const id = communities.get(node.id);
      if (id !== undefined) node.community = id;
    }
    const byId = new Map(nodes.map((node) => [node.id, node]));
    this.cache = { nodes, links, byId };
    return this.cache;
  }

  /**
   * The layout is always computed on the same subset, whatever the UI filters:
   * a layout that reshuffles when you hide an edge type destroys spatial memory.
   */
  layoutInput(): { nodes: NodeDTO[]; links: LinkDTO[] } {
    const { nodes, links } = this.data();
    const ids = new Set(nodes.map((node) => node.id));
    return {
      nodes,
      links: links.filter(
        (link) =>
          !DEFAULT_EXCLUDED_TYPES.includes(link.type) &&
          link.confidence >= 0.5 &&
          ids.has(link.source) &&
          ids.has(link.target) &&
          link.source !== link.target,
      ),
    };
  }

  graph(types: string[] | null, confidence: number): GraphResponse {
    const { nodes, links } = this.data();
    const visible = new Set(types && types.length > 0 ? types : []);
    const useDefaults = types === null;
    const kept = links.filter((link) => {
      if (useDefaults && DEFAULT_EXCLUDED_TYPES.includes(link.type)) return false;
      if (!useDefaults && visible.size > 0 && !visible.has(link.type)) return false;
      return link.confidence >= confidence;
    });
    return {
      revision: this.revision(),
      nodes,
      links: kept,
      types: [...new Set(kept.map((link) => link.type))].sort(),
      confidence,
    };
  }

  fileDetail(id: string): FileDetailResponse | null {
    const node = this.data().byId.get(id);
    if (!node) return null;

    const symbolColumns = this.hasColumn('symbols', 'cognitive')
      ? 'cognitive'
      : 'null as cognitive';
    const cyclomatic = this.hasColumn('symbols', 'cyclomatic')
      ? 'cyclomatic'
      : 'null as cyclomatic';

    const symbols: SymbolDTO[] = this.hasTable('symbols')
      ? this.all(
          `select name, kind, line, is_dead, visibility, return_type, params,
                  ${symbolColumns}, ${cyclomatic}
             from symbols where node_id = ? order by line, name limit 500`,
          [id],
        ).map((row) => ({
          name: str(row.name),
          kind: str(row.kind),
          line: num(row.line),
          isDead: num(row.is_dead) === 1,
          visibility: str(row.visibility, 'public'),
          returnType: str(row.return_type),
          params: str(row.params),
          cognitive: nullableNum(row.cognitive),
          cyclomatic: nullableNum(row.cyclomatic),
        }))
      : [];

    const names = new Map(this.data().nodes.map((entry) => [entry.id, entry.name]));
    const toConnection = (row: Row): ConnectionDTO => ({
      id: str(row.id),
      name: names.get(str(row.id)) ?? str(row.id),
      type: str(row.type),
      confidence: num(row.confidence, 1),
    });

    const outbound: ConnectionDTO[] = this.hasTable('edges')
      ? this.all('select target as id, type, confidence from edges where source = ?', [id]).map(
          toConnection,
        )
      : [];
    const inbound: ConnectionDTO[] = this.hasTable('edges')
      ? this.all('select source as id, type, confidence from edges where target = ?', [id]).map(
          toConnection,
        )
      : [];

    const cycles: CycleDTO[] = [];
    if (this.hasTable('cycles')) {
      const rows = this.all(
        `select c.cycle_id as id, c.node_id as nid
           from cycles c
          where c.cycle_id in (select cycle_id from cycles where node_id = ?)
          order by c.cycle_id, c.position`,
        [id],
      );
      const byCycle = new Map<number, { id: string; name: string }[]>();
      for (const row of rows) {
        const cycleId = num(row.id);
        const memberId = str(row.nid);
        const list = byCycle.get(cycleId) ?? [];
        list.push({ id: memberId, name: names.get(memberId) ?? memberId });
        byCycle.set(cycleId, list);
      }
      for (const [cycleId, members] of byCycle) cycles.push({ id: cycleId, nodes: members });
    }

    const cochange: CochangeDTO[] = this.hasTable('cochange_pairs')
      ? this.all(
          `select file_b as id, cochanges, jaccard from cochange_pairs where file_a = ?
           union all
           select file_a as id, cochanges, jaccard from cochange_pairs where file_b = ?
           order by cochanges desc limit 5`,
          [id, id],
        ).map((row) => ({
          id: str(row.id),
          cochanges: num(row.cochanges),
          jaccard: num(row.jaccard),
        }))
      : [];

    return {
      node,
      symbols,
      inbound,
      outbound,
      cycles,
      cochange,
      deadSymbols: symbols.filter((symbol) => symbol.isDead).length,
    };
  }

  search(query: string, limit = 20): SearchHit[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    if (!this.hasTable('nodes')) return [];
    const like = `%${needle.replace(/[%_]/g, (match) => `\\${match}`)}%`;
    return this.all(
      `select id, name, language from nodes
        where lower(name) like ? escape '\\' or lower(id) like ? escape '\\'
        order by length(id), id limit ?`,
      [like, like, limit],
    ).map((row) => ({
      id: str(row.id),
      name: str(row.name),
      language: str(row.language),
    }));
  }

  hotspots(limit = 20): HotspotDTO[] {
    const { nodes } = this.data();
    const maxLines = Math.max(1, ...nodes.map((node) => node.lines));
    const scored = nodes.map((node) => {
      const complexity = Math.log1p(Math.max(0, node.complexity));
      const fanIn = Math.log1p(Math.max(0, node.fanIn));
      const size = Math.log1p(node.lines) / Math.log1p(maxLines);
      return {
        id: node.id,
        name: node.name,
        language: node.language,
        score: (complexity * fanIn * (0.25 + size)) / 10,
        complexity: node.complexity,
        cognitive: node.cognitive,
        fanIn: node.fanIn,
        lines: node.lines,
      };
    });
    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    return scored.slice(0, Math.max(1, limit));
  }
}

function readCapabilities(db: Database): Capabilities {
  const tableRows = db.exec(
    "select name from sqlite_master where type in ('table', 'view') order by name",
  );
  const tables = (tableRows[0]?.values ?? []).map((row) => String(row[0]));
  const columnsOf = (table: string): string[] => {
    if (!tables.includes(table)) return [];
    const result = db.exec(`pragma table_info(${table})`);
    return (result[0]?.values ?? []).map((row) => String(row[1]));
  };
  return {
    tables,
    nodeColumns: columnsOf('nodes'),
    symbolColumns: columnsOf('symbols'),
  };
}
