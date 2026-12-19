/**
 * 本地 OSM 地名/类别检索索引。
 *
 * 该索引只处理已下载包的数据，不访问 provider。浏览器端应将同一个类
 * 放进 Web Worker 或 WASM worker，避免阻塞 4K 视图的绘制线程。
 */

export interface SearchPlace {
  id: string
  name: string
  aliases?: string[]
  category: string
  address?: string
  lon: number
  lat: number
}

export interface SearchRequest {
  query?: string
  category?: string
  scope?: readonly [west: number, south: number, east: number, north: number]
  limit?: number
}

export interface SearchResult extends SearchPlace {
  categoryLabel: string
  score: number
}

export interface OrganicCategory {
  key: string
  label: string
}

export const ORGANIC_MAP_CATEGORIES: readonly OrganicCategory[] = [
  { key: 'eat', label: '餐饮' },
  { key: 'hotel', label: '酒店' },
  { key: 'food', label: '食品' },
  { key: 'tourism', label: '旅游' },
  { key: 'transport', label: '交通' },
  { key: 'fuel', label: '加油' },
  { key: 'parking', label: '停车' },
  { key: 'shopping', label: '购物' },
  { key: 'secondhand', label: '二手' },
  { key: 'atm', label: 'ATM' },
  { key: 'nightlife', label: '夜生活' },
  { key: 'children', label: '儿童' },
  { key: 'bank', label: '银行' },
  { key: 'entertainment', label: '娱乐' },
  { key: 'water', label: '饮水' },
  { key: 'hospital', label: '医院' },
  { key: 'pharmacy', label: '药店' },
  { key: 'recycling', label: '回收' },
  { key: 'rv', label: '房车' },
  { key: 'police', label: '警察' },
  { key: 'toilet', label: '厕所' },
  { key: 'post', label: '邮政' },
]

export class MapSearchIndex {
  private readonly places: SearchPlace[]
  private readonly byTerm = new Map<string, Set<number>>()
  private readonly byCategory = new Map<string, Set<number>>()

  constructor(places: SearchPlace[]) {
    this.places = places.map((place) => ({
      ...place,
      aliases: place.aliases ? [...place.aliases] : [],
    }))
    for (const [index, place] of this.places.entries()) {
      this.addToMap(this.byCategory, place.category, index)
      for (const term of searchableTerms(place)) {
        this.addToMap(this.byTerm, term, index)
      }
    }
  }

  search(request: SearchRequest): SearchResult[] {
    const query = normalizeText(request.query ?? '')
    const category = request.category?.trim() ?? ''
    const limit = normalizeLimit(request.limit)
    if (!query && !category) return []

    const candidates = this.candidates(query, category)
    const results: SearchResult[] = []
    for (const index of candidates) {
      const place = this.places[index]
      if (!inScope(place, request.scope)) continue
      const score = scorePlace(place, query, category)
      if (score <= 0) continue
      results.push({
        ...place,
        categoryLabel: categoryLabel(place.category),
        score,
      })
    }
    results.sort((a, b) => (
      b.score - a.score
      || a.name.localeCompare(b.name, 'zh-CN')
      || a.id.localeCompare(b.id)
    ))
    return results.slice(0, limit)
  }

  private candidates(query: string, category: string): Set<number> {
    const categorySet = category ? this.byCategory.get(category) : undefined
    if (!query) return categorySet ?? new Set()
    const terms = queryTerms(query)
    const result = new Set<number>()
    for (const term of terms) {
      for (const index of this.byTerm.get(term) ?? []) result.add(index)
    }
    if (categorySet) {
      for (const index of result) {
        if (!categorySet.has(index)) result.delete(index)
      }
    }
    return result
  }

  private addToMap(
    map: Map<string, Set<number>>,
    key: string,
    index: number,
  ): void {
    const bucket = map.get(key)
    if (bucket) bucket.add(index)
    else map.set(key, new Set([index]))
  }
}

function searchableTerms(place: SearchPlace): string[] {
  const values = [
    place.name,
    place.category,
    place.address ?? '',
    ...(place.aliases ?? []),
  ]
  return [...new Set(values.flatMap((value) => queryTerms(normalizeText(value))))]
}

function queryTerms(value: string): string[] {
  const text = normalizeText(value)
  if (!text) return []
  const terms = new Set<string>()
  for (const token of text.split(/\s+/)) {
    if (!token) continue
    terms.add(token)
    if (token.length >= 2) {
      for (let index = 0; index <= token.length - 2; index += 1) {
        terms.add(token.slice(index, index + 2))
      }
    }
  }
  terms.add(text)
  return [...terms]
}

function scorePlace(place: SearchPlace, query: string, category: string): number {
  if (category && place.category !== category) return 0
  if (!query) return 100
  const values = [
    normalizeText(place.name),
    ...(place.aliases ?? []).map(normalizeText),
    normalizeText(place.address ?? ''),
  ]
  let score = 0
  for (const value of values) {
    if (value === query) score = Math.max(score, 1000)
    else if (value.startsWith(query)) score = Math.max(score, 600)
    else if (value.includes(query)) score = Math.max(score, 400)
    else {
      const terms = queryTerms(query)
      if (terms.every((term) => value.includes(term))) score = Math.max(score, 250)
    }
  }
  if (normalizeText(place.category) === query) score = Math.max(score, 150)
  return score
}

function inScope(
  place: SearchPlace,
  scope: SearchRequest['scope'],
): boolean {
  if (!scope) return true
  const [west, south, east, north] = scope
  return (
    place.lon >= west
    && place.lon <= east
    && place.lat >= south
    && place.lat <= north
  )
}

function normalizeText(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase()
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined) return 20
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('limit 必须是正整数')
  }
  return Math.min(value, 100)
}

function categoryLabel(category: string): string {
  return ORGANIC_MAP_CATEGORIES.find((row) => row.key === category)?.label
    ?? category
}
