/**
 * SQLite FTS5 检索索引的只读访问层。
 *
 * 新包使用 `search.sqlite` 保存大区域地址与地点；FTS5 负责前缀匹配，
 * R*Tree 负责视野过滤。旧包的 `search.json` 仍由 `store.mjs` 兼容读取。
 * 本模块只读，不修改运行时挂载的包目录。
 */

import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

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

const MAX_RESULTS = 100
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
const LAYER_PRIORITY = {
  place: 0,
  poi: 1,
  address: 2,
  park: 3,
  mountain_peak: 4,
  water_name: 5,
  transportation_name: 6,
}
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
    if (meta.format !== SEARCH_META_FORMAT) {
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
    let rows = text
      ? this.searchText(text, category, bbox)
      : this.browse(category, bbox, center, sort)
    if (center) rows = rows.map((row) => withDistance(row, center))
    rows = sortRows(rows, text, sort)
    return {
      index_version: this.indexVersion(),
      results: rows.slice(0, limit),
    }
  }

  searchText(text, category, bbox) {
    const match = buildMatchQuery(text)
    let rows = match ? this.fts(match, category, bbox) : []
    if (rows.length === 0 && text.length >= 2) {
      rows = this.like(text, category, bbox)
    }
    return dedupeRows(rows)
  }

  fts(match, category, bbox) {
    const where = buildWhere(category, bbox, false)
    const sql = `
      SELECT ${SELECT_COLUMNS}
      FROM places_fts f
      JOIN places p ON p.rowid = f.rowid
      WHERE places_fts MATCH ? ${where.sql}
      ORDER BY p.rowid
      LIMIT ?
    `
    return this.all(
      sql,
      match,
      ...where.params,
      CANDIDATE_LIMIT,
    )
  }

  like(text, category, bbox) {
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
      ORDER BY p.rowid
      LIMIT ?
    `
    return this.all(
      sql,
      pattern,
      pattern,
      pattern,
      ...where.params,
      CANDIDATE_LIMIT,
    )
  }

  browse(category, bbox, center, sort) {
    const where = buildWhere(category, bbox, true)
    const distance = sort === 'distance' && center
    const order = distance
      ? `((p.lon - ?) * (p.lon - ?) + (p.lat - ?) * (p.lat - ?))`
      : `${LAYER_ORDER_SQL}, p.name COLLATE NOCASE, p.id`
    const params = distance
      ? [center[0], center[0], center[1], center[1]]
      : []
    const sql = `
      SELECT ${SELECT_COLUMNS}
      FROM places p
      WHERE 1 = 1 ${where.sql}
      ORDER BY ${order}
      LIMIT ?
    `
    return this.all(
      sql,
      ...where.params,
      ...params,
      distance ? DISTANCE_CANDIDATE_LIMIT : CANDIDATE_LIMIT,
    )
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
    } else {
      clauses.push('p.lon BETWEEN ? AND ? AND p.lat BETWEEN ? AND ?')
      params.push(bbox[0], bbox[2], bbox[1], bbox[3])
    }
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

function sortRows(rows, text, sort) {
  return rows.sort((left, right) => {
    if (sort === 'distance') {
      const difference = left.distance_km - right.distance_km
      if (difference !== 0) return difference
    }
    if (text) {
      const score = relevance(left, text) - relevance(right, text)
      if (score !== 0) return score
    }
    return layerPriority(left.layer) - layerPriority(right.layer)
      || String(left.name).localeCompare(String(right.name), 'zh-CN')
      || String(left.id).localeCompare(String(right.id))
  })
}

function relevance(place, text) {
  const name = normalizeText(place.name)
  const aliases = (Array.isArray(place.aliases) ? place.aliases : [])
    .map(normalizeText)
  let match = 3
  if (name === text || aliases.includes(text)) match = 0
  else if (name.startsWith(text)) match = 1
  else if (aliases.some((alias) => alias.startsWith(text))) match = 2
  const placeBias = place.layer === 'place' ? 0 : 1
  const rank = Number(place.rank) || 999
  return match * 10_000 + placeBias * 1_000 + rank
}

function layerPriority(layer) {
  return LAYER_PRIORITY[layer] ?? 9
}

function withDistance(place, center) {
  return {
    ...place,
    distance_km: Math.round(
      haversineKm(center[0], center[1], Number(place.lon), Number(place.lat))
      * 100,
    ) / 100,
  }
}

function haversineKm(lon1, lat1, lon2, lat2) {
  const radians = Math.PI / 180
  const dLat = (lat2 - lat1) * radians
  const dLon = (lon2 - lon1) * radians
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * radians) * Math.cos(lat2 * radians)
    * Math.sin(dLon / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase()
}

function normalizeLimit(value) {
  const number = Number(value ?? 10)
  if (!Number.isFinite(number) || number < 1) return 10
  return Math.min(Math.floor(number), MAX_RESULTS)
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}
