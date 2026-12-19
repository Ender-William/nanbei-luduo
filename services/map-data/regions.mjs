/** Organic Maps 区域元数据目录；只读快照，不包含 .mwm 地图包。 */

import { readFileSync } from 'node:fs'

const CATALOG_PATH = new URL(
  './catalog/organic-maps-regions.json',
  import.meta.url,
)
const CODE_PATTERN = /^[A-Z0-9][A-Z0-9._:-]{0,31}$/
const LEVELS = new Set(['global', 'country', 'region', 'province'])
const GROUPS = new Set(['global', 'greater-china', 'europe', 'world'])

export function loadRegionCatalog(path = CATALOG_PATH) {
  return parseRegionCatalog(readFileSync(path, 'utf8'))
}

export function parseRegionCatalog(raw) {
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Organic Maps 区域目录格式不合法')
  }
  if (!Number.isInteger(parsed.revision) || !Array.isArray(parsed.entries)) {
    throw new Error('Organic Maps 区域目录缺少 revision 或 entries')
  }
  const codes = new Set()
  for (const row of parsed.entries) {
    if (!row || !CODE_PATTERN.test(String(row.code || ''))) {
      throw new Error('Organic Maps 区域目录包含非法区域代码')
    }
    if (codes.has(row.code)) {
      throw new Error(`Organic Maps 区域代码重复：${row.code}`)
    }
    codes.add(row.code)
  }
  for (const row of parsed.entries) {
    if (!String(row.name || '').trim()
      || !String(row.nameEn || row.name_en || '').trim()) {
      throw new Error(`Organic Maps 区域名称缺失：${row.code}`)
    }
    if (!LEVELS.has(row.level)) {
      throw new Error(`Organic Maps 区域层级非法：${row.code}`)
    }
    if (!GROUPS.has(row.group)) {
      throw new Error(`Organic Maps 区域分组非法：${row.code}`)
    }
    if (row.parentCode && !codes.has(row.parentCode)) {
      throw new Error(`Organic Maps 父级区域缺失：${row.code}`)
    }
    if (row.referenceBytes != null
      && (!Number.isInteger(row.referenceBytes) || row.referenceBytes < 0)) {
      throw new Error(`Organic Maps 参考体积非法：${row.code}`)
    }
  }
  return parsed
}
