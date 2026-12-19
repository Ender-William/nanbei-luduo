/**
 * 构建端 SQLite FTS5 检索索引。
 *
 * 使用 contentless FTS5 与 R*Tree，避免把 17 万级地址全部展开为
 * JavaScript 对象；产物只写入运行时包目录，不进入 Git。
 */

import { existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import {
  SEARCH_META_FORMAT,
  SEARCH_SCHEMA_SQL,
  SEARCH_SCHEMA_VERSION,
} from '../search-db.mjs'

export function writeSearchDatabase(path, options) {
  const temporary = `${path}.tmp-${process.pid}`
  rmSync(temporary, { force: true })
  let db = new DatabaseSync(temporary)
  try {
    db.exec('PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF;')
    db.exec(SEARCH_SCHEMA_SQL)
    const insertPlace = db.prepare(`
      INSERT INTO places(
        id, name, address, aliases, category, lon, lat, layer,
        source_class, rank
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertFts = db.prepare(`
      INSERT INTO places_fts(rowid, name, address, aliases_text)
      VALUES (?, ?, ?, ?)
    `)
    const insertRtree = db.prepare(`
      INSERT INTO places_rtree(rowid, min_lon, max_lon, min_lat, max_lat)
      VALUES (?, ?, ?, ?, ?)
    `)
    const insertMeta = db.prepare(
      'INSERT INTO meta(key, value) VALUES (?, ?)',
    )
    let entryCount = 0
    db.exec('BEGIN')
    for (const place of options.places) {
      if (!isIndexable(place)) continue
      const isAddress = place.layer === 'address'
      const aliases = Array.isArray(place.aliases)
        ? place.aliases.map(String).filter(Boolean)
        : []
      const result = insertPlace.run(
        isAddress ? '' : String(place.id),
        String(place.name),
        isAddress && place.address === place.name
          ? ''
          : String(place.address || ''),
        JSON.stringify(isAddress ? [] : aliases),
        String(place.category || 'other'),
        Number(place.lon),
        Number(place.lat),
        String(place.layer || 'poi'),
        isAddress ? '' : String(place.source_class || ''),
        Number(place.rank) || 0,
      )
      const rowid = Number(result.lastInsertRowid)
      insertFts.run(
        rowid,
        String(place.name),
        String(place.address || ''),
        aliases.join(' '),
      )
      insertRtree.run(
        rowid,
        Number(place.lon),
        Number(place.lon),
        Number(place.lat),
        Number(place.lat),
      )
      entryCount += 1
    }
    insertMeta.run('format', SEARCH_META_FORMAT)
    insertMeta.run('schema_version', SEARCH_SCHEMA_VERSION)
    insertMeta.run('region_code', String(options.regionCode || ''))
    insertMeta.run('package_version', String(options.packageVersion || ''))
    insertMeta.run('index_version', String(options.indexVersion || ''))
    insertMeta.run('entry_count', String(entryCount))
    db.exec('COMMIT')
    db.exec("INSERT INTO places_fts(places_fts) VALUES('optimize')")
    db.exec('PRAGMA optimize')
    db.close()
    db = null
    replaceIndex(temporary, path)
    return {
      entries: entryCount,
      bytes: statSync(path).size,
    }
  } catch (error) {
    try {
      db?.close()
    } catch {
      // 关闭失败不覆盖原始构建错误。
    }
    rmSync(temporary, { force: true })
    throw error
  }
}

function replaceIndex(temporary, path) {
  const backup = `${path}.bak-${process.pid}`
  rmSync(backup, { force: true })
  const hadExisting = existsSync(path)
  if (hadExisting) renameSync(path, backup)
  try {
    renameSync(temporary, path)
  } catch (error) {
    if (hadExisting && !existsSync(path) && existsSync(backup)) {
      renameSync(backup, path)
    }
    throw error
  }
  if (hadExisting) {
    try {
      rmSync(backup, { force: true })
    } catch {
      console.warn(`旧检索索引备份未清理：${backup}`)
    }
  }
}

function isIndexable(place) {
  const lon = Number(place?.lon)
  const lat = Number(place?.lat)
  return Boolean(place?.id)
    && Boolean(String(place?.name || '').trim())
    && Number.isFinite(lon)
    && Number.isFinite(lat)
    && lon >= -180
    && lon <= 180
    && lat >= -90
    && lat <= 90
}
