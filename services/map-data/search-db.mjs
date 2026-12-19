/**
 * SQLite FTS5 检索索引的只读访问层。
 *
 * 新包使用 `search.sqlite` 保存大区域地址与地点；FTS5 负责前缀匹配，
 * R*Tree 负责视野过滤。旧包的 `search.json` 仍由 `store.mjs` 兼容读取。
 * 本模块只读，不修改运行时挂载的包目录。
 */

import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { normalizeLimit, normalizeText, sortRows, withDistance } from './search-order.mjs'

export const SEARCH_FORMAT = 'sqlite-fts5'
export const SEARCH_META_FORMAT = 'pseudos-search-fts5'
export const SEARCH_DB_FILENAME = 'search.sqlite'
export const SEARCH_SCHEMA_VERSION = '1'

export const SEARCH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS places(
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  category TEXT NOT NULL DEFAULT 'other',
  lon REAL NOT NULL,
  lat REAL NOT NULL,
  layer TEXT NOT NULL,
  source_class TEXT NOT NULL,
  rank INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS places_category
  ON places(category);
CREATE INDEX IF NOT EXISTS places_lon
  ON places(lon);
CREATE VIRTUAL TABLE IF NOT EXISTS places_fts USING fts5(
  name,
  address,
  aliases_text,
  content='',
  tokenize='unicode61 remove_diacritics 2',
  detail=none,
  columnsize=0
);
CREATE VIRTUAL TABLE IF NOT EXISTS places_rtree USING rtree(
  rowid,
  min_lon,
  max_lon,
  min_lat,
  max_lat
);
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

// 查询最终只返回最多 100 条；限制候选池可避免 0.5 核容器在宽泛文本
// 查询时对上千条结果做对象转换、去重和多语言排序。
const CANDIDATE_LIMIT = 256
const DISTANCE_CANDIDATE_LIMIT = 128
const SEARCH_PAGE_CACHE_MIB = 16
const KIB_PER_MIB = 1024
const SELECT_COLUMNS = `
  p.rowid AS internal_rowid,
  p.id,
  p.name,
  p.address,
  p.aliases,
  p.category,
  p.lon,
  p.lat,
  p.layer,
  p.source_class,
  p.rank
`
const LAYER_ORDER_SQL = `
  CASE p.layer
    WHEN 'place' THEN 0
    WHEN 'poi' THEN 1
    WHEN 'address' THEN 2
    WHEN 'park' THEN 3
    WHEN 'mountain_peak' THEN 4
    WHEN 'water_name' THEN 5
    WHEN 'transportation_name' THEN 6
    ELSE 9
  END
`

// 距离比较只需要 haversine 中单调递增的中间值，避免候选截断后漏掉最近点。
const DISTANCE_SQL = [
  'pow(sin(radians(p.lat - ?) / 2), 2)',
  '+ cos(radians(?)) * cos(radians(p.lat)) * pow(sin(radians(p.lon - ?) / 2), 2)',
].join(' ')

function queryOrder(text, center, sort) {
  if (sort === 'distance' && center) {
    return { sql: DISTANCE_SQL + ', p.rowid', params: [center[1], center[1], center[0]] }
  }
  const priority = LAYER_ORDER_SQL + ', p.name COLLATE NOCASE, p.id'
  if (!text) return { sql: priority, params: [] }
  return {
    sql: 'CASE WHEN p.name = ? COLLATE NOCASE THEN 0 ' +
      'WHEN instr(lower(p.aliases), json_quote(?)) > 0 THEN 0 ' +
      'WHEN instr(lower(p.name), ?) = 1 THEN 1 ELSE 2 END, ' +
      LAYER_ORDER_SQL + ', coalesce(nullif(p.rank, 0), 999), p.rowid',
    params: [text, text, text],
  }
}

export class SearchIndexError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.code = code
  }
}

/**
 * 打开一个只读 SQLite 检索索引。
 *
 * @param {string} path `search.sqlite` 路径
 * @returns {SqliteSearchIndex}
 * @throws {SearchIndexError} 文件缺失、损坏或 schema 不符合约定
 */
export function openSearchDatabase(path) {
  if (!existsSync(path)) {
    throw new SearchIndexError(
      'MAP_DATA_SEARCH_404',
      '本地地图搜索索引不存在',
    )
  }
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    // 默认 2 MiB 页缓存会在 9p/绑定挂载上反复读取索引页。16 MiB
    // 足以保留完整区域 FTS 工作集，又让最多 8 个打开包的缓存有界。
    db.exec(
      `PRAGMA cache_size = -${SEARCH_PAGE_CACHE_MIB * KIB_PER_MIB}`,
    )
    const meta = readMeta(db)
    if (meta.format !== SEARCH_META_FORMAT || meta.schema_version !== SEARCH_SCHEMA_VERSION) {
      throw new SearchIndexError(
        'MAP_DATA_SEARCH_500',
        '检索索引格式不受支持',
      )
    }
    verifySchema(db)
    return new SqliteSearchIndex(db, meta)
  } catch (error) {
    db?.close()
    if (error instanceof SearchIndexError) throw error
    throw new SearchIndexError(
      'MAP_DATA_SEARCH_500',
      `检索索引无法打开：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

class SqliteSearchIndex {
  constructor(db, meta) {
    this.db = db
    this.meta = meta
    this.regionCode = String(meta.region_code || '')
    this.statements = new Map()
  }

  /** 返回索引版本，供 `/v1/search` 响应透传。 */
  indexVersion() {
    return this.meta.index_version || 'unknown'
  }

  /**
   * 在本地索引中检索。
   *
   * @param {object} options 已归一化的查询、类别、bbox、中心点和排序
   * @returns {{index_version: string, results: object[]}}
   */
  search(options = {}) {
    const text = normalizeText(options.query)
    const category = String(options.category || '').trim()
    const limit = normalizeLimit(options.limit)
    const bbox = Array.isArray(options.bbox) ? options.bbox : null
    const center = Array.isArray(options.center) ? options.center : null
    const sort = String(options.sort || '') === 'distance' && center
      ? 'distance'
      : 'relevance'
    const order = queryOrder(text, center, sort)
    const rows = text ? this.searchText(text, category, bbox, order) : this.browse(category, bbox, order, options.useRtree)
    const selected = sortRows(rows, text, sort, center).slice(0, limit)
    return {
      index_version: this.indexVersion(),
      results: center ? selected.map(row => withDistance(row, center)) : selected,
    }
  }

  searchText(text, category, bbox, order) {
    const match = buildMatchQuery(text)
    let rows = match ? this.fts(match, category, bbox, order) : []
    if (rows.length === 0 && text.length >= 2) {
      rows = this.like(text, category, bbox, order)
    }
    return dedupeRows(rows)
  }

  fts(match, category, bbox, order) {
    const where = buildWhere(category, bbox, false)
    const sql = `
      SELECT ${SELECT_COLUMNS}
      FROM places_fts f
      JOIN places p ON p.rowid = f.rowid
      WHERE places_fts MATCH ? ${where.sql}
      ORDER BY ${order.sql}
      LIMIT ?
    `
    return this.all(
      sql,
      match,
      ...where.params,
      ...order.params,
      CANDIDATE_LIMIT,
    )
  }

  like(text, category, bbox, order) {
    const where = buildWhere(category, bbox, false)
    const pattern = `%${escapeLike(text)}%`
    const sql = `
      SELECT ${SELECT_COLUMNS}
      FROM places p
      WHERE (
        p.name LIKE ? ESCAPE '\\'
        OR p.address LIKE ? ESCAPE '\\'
        OR p.aliases LIKE ? ESCAPE '\\'
      ) ${where.sql}
      ORDER BY ${order.sql}
      LIMIT ?
    `
    return this.all(
      sql,
      pattern,
      pattern,
      pattern,
      ...where.params,
      ...order.params,
      CANDIDATE_LIMIT,
    )
  }

  browse(category, bbox, order, useRtree = true) {
    const where = buildWhere(category, bbox, useRtree)
    const sql = `
      SELECT ${SELECT_COLUMNS}
      FROM places p
      WHERE 1 = 1 ${where.sql}
      ORDER BY ${order.sql}
      LIMIT ?
    `
    const limit = order.params.length ? DISTANCE_CANDIDATE_LIMIT : CANDIDATE_LIMIT
    return this.all(sql, ...where.params, ...order.params, limit)
  }

  all(sql, ...params) {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.db.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement.all(...params).map(
      (row) => toResult(row, this.regionCode),
    )
  }

  close() {
    this.statements.clear()
    this.db.close()
  }
}

function readMeta(db) {
  const rows = db.prepare('SELECT key, value FROM meta').all()
  return Object.fromEntries(
    rows.map((row) => [String(row.key), String(row.value)]),
  )
}

function verifySchema(db) {
  const names = new Set(
    db.prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')",
    ).all().map((row) => String(row.name)),
  )
  for (const name of ['places', 'places_fts', 'places_rtree', 'meta']) {
    if (!names.has(name)) {
      throw new SearchIndexError(
        'MAP_DATA_SEARCH_500',
        `检索索引缺少 ${name}`,
      )
    }
  }
}

function buildWhere(category, bbox, useRtree) {
  const clauses = []
  const params = []
  if (category) {
    clauses.push('p.category = ?')
    params.push(category)
  }
  if (bbox) {
    if (useRtree) {
      clauses.push(`
        p.rowid IN (
          SELECT rowid FROM places_rtree
          WHERE min_lon <= ? AND max_lon >= ?
            AND min_lat <= ? AND max_lat >= ?
        )
      `)
      params.push(bbox[2], bbox[0], bbox[3], bbox[1])
    }
    // RTree 使用单精度向外扩张的边界，必须用原始双精度坐标复核。
    clauses.push('p.lon BETWEEN ? AND ? AND p.lat BETWEEN ? AND ?')
    params.push(bbox[0], bbox[2], bbox[1], bbox[3])
  }
  return {
    sql: clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : '',
    params,
  }
}

function buildMatchQuery(text) {
  const tokens = text
    .split(/[\s\p{P}\p{S}]+/u)
    .filter(Boolean)
    .slice(0, 12)
  if (tokens.length === 0) return ''
  return tokens
    .map((token) => `"${token.replaceAll('"', '""')}"*`)
    .join(' AND ')
}

function toResult(row, regionCode) {
  const rowid = Number(row.internal_rowid)
  return {
    id: String(row.id || `${regionCode || 'local'}-address-${rowid}`),
    name: String(row.name),
    aliases: parseAliases(row.aliases),
    category: String(row.category || 'other'),
    address: String(row.address || ''),
    lon: Number(row.lon),
    lat: Number(row.lat),
    layer: String(row.layer || 'poi'),
    source_class: String(row.source_class || ''),
    rank: Number(row.rank) || 0,
    _rowid: rowid,
  }
}

function parseAliases(value) {
  try {
    const parsed = JSON.parse(String(value || '[]'))
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

function dedupeRows(rows) {
  const seen = new Set()
  const unique = []
  for (const row of rows) {
    if (seen.has(row._rowid)) continue
    seen.add(row._rowid)
    unique.push(row)
  }
  return unique
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}
