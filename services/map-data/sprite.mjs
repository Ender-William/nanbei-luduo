/**
 * 服务端矢量图标 sprite：白色象形符号由本服务提供，浏览器只读取
 * 同源图标资源并在本地 GPU 图集中着色。这里不生成地图瓦片或图片底图。
 */

const SPRITE_SIZE = 512
const CELL = 128
const COLUMNS = 4
const SPRITE_ICONS = [
  ['hospital', '医院'],
  ['pharmacy', '药店'],
  ['transport', '交通'],
  ['fuel', '加油'],
  ['parking', '停车'],
  ['police', '警务'],
  ['water', '饮水'],
  ['toilet', '厕所'],
  ['post', '邮政'],
  ['tourism', '旅游'],
  ['eat', '餐饮'],
  ['hotel', '住宿'],
  ['bank', '银行'],
  ['atm', 'ATM'],
  ['shopping', '购物'],
  ['aerodrome', '机场'],
]
const SPRITE_STYLES = new Set([
  'default-light',
  'default-dark',
  'vehicle-light',
  'vehicle-dark',
  'outdoors-light',
  'outdoors-dark',
])

/** 返回 sprite 元数据；坐标是 512×512 SVG 图集中的像素框。 */
export function buildSpriteMetadata(style) {
  assertSpriteStyle(style)
  return {
    image: `/v1/sprite/${style}.svg`,
    width: SPRITE_SIZE,
    height: SPRITE_SIZE,
    icons: SPRITE_ICONS.map(([id, label], index) => ({
      id,
      label,
      x: (index % COLUMNS) * CELL,
      y: Math.floor(index / COLUMNS) * CELL,
      width: CELL,
      height: CELL,
    })),
  }
}

/** 构建固定网格 sprite；保持白色符号，以便客户端按类别着色。 */
export function buildSpriteSvg(style) {
  assertSpriteStyle(style)
  const groups = SPRITE_ICONS.map(([id], index) => {
    const x = (index % COLUMNS) * CELL
    const y = Math.floor(index / COLUMNS) * CELL
    return `<g id="${id}" transform="translate(${x} ${y})">${iconShape(id)}</g>`
  }).join('')
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SPRITE_SIZE}"`,
    ` height="${SPRITE_SIZE}" viewBox="0 0 ${SPRITE_SIZE} ${SPRITE_SIZE}"`,
    ' fill="none" stroke="#fff" stroke-width="8" stroke-linecap="round"',
    ` stroke-linejoin="round">${groups}</svg>`,
  ].join('')
}

function assertSpriteStyle(style) {
  if (!SPRITE_STYLES.has(String(style || ''))) {
    throw new Error('地图 sprite 样式不存在')
  }
}

function iconShape(id) {
  switch (id) {
    case 'hospital':
      return '<rect x="28" y="28" width="72" height="72" rx="12"/>'
        + '<path d="M64 44v40M44 64h40"/>'
    case 'pharmacy':
      return '<circle cx="64" cy="64" r="36"/>'
        + '<path d="M64 46v36M46 64h36"/>'
    case 'transport':
      return '<rect x="34" y="24" width="60" height="68" rx="10"/>'
        + '<rect x="44" y="36" width="40" height="22" fill="#fff" stroke="none"/>'
        + '<circle cx="48" cy="100" r="6" fill="#fff" stroke="none"/>'
        + '<circle cx="80" cy="100" r="6" fill="#fff" stroke="none"/>'
    case 'fuel':
      return '<rect x="34" y="28" width="40" height="70" rx="6"/>'
        + '<path d="M74 42h18v46q0 12-12 12h-8"/>'
    case 'parking':
      return '<path d="M46 100V28h24q18 0 18 20t-18 20H46"/>'
    case 'police':
      return '<path d="M64 24 96 38l-4 44q-4 18-28 26-24-8-28-26l-4-44 32-14Z"/>'
    case 'water':
      return '<path d="M64 24C44 52 34 68 34 82a30 30 0 0 0 60 0c0-14-10-30-30-58Z"/>'
    case 'toilet':
      return '<text x="64" y="80" text-anchor="middle" font-size="42"'
        + ' font-family="Arial,sans-serif" font-weight="700"'
        + ' fill="#fff" stroke="none">WC</text>'
    case 'post':
      return '<rect x="26" y="36" width="76" height="56" rx="6"/>'
        + '<path d="m28 40 36 28 36-28"/>'
    case 'tourism':
      return '<rect x="24" y="40" width="80" height="56" rx="8"/>'
        + '<circle cx="64" cy="68" r="18"/>'
        + '<rect x="38" y="32" width="18" height="10" rx="3"/>'
    case 'eat':
      return '<path d="M44 28v28m-8-28v24m16-24v24m-8 4v48"/>'
        + '<path d="M84 28q12 20-2 38v38"/>'
    case 'hotel':
      return '<path d="M26 84h76M30 84V46m0 20h70v18"/>'
        + '<circle cx="40" cy="54" r="9" fill="#fff" stroke="none"/>'
    case 'bank':
      return '<path d="m26 48 38-22 38 22-38 14-38-14Z"/>'
        + '<path d="M34 56v38M54 56v38M74 56v38M94 56v38M26 104h76"/>'
    case 'atm':
      return '<text x="64" y="76" text-anchor="middle" font-size="34"'
        + ' font-family="Arial,sans-serif" font-weight="700"'
        + ' fill="#fff" stroke="none">ATM</text>'
    case 'shopping':
      return '<rect x="30" y="48" width="68" height="54" rx="6"/>'
        + '<path d="M44 48a20 20 0 0 1 40 0"/>'
    case 'aerodrome':
      return '<path d="M26 68 58 60 80 26l10 3-14 29 28-4 6 8-46 16'
        + ' -14 26-10-1 8-27Z" fill="#fff" stroke="none"/>'
    default:
      return '<circle cx="64" cy="64" r="34"/>'
  }
}
