/** Planetiler 构建参数的用户输入适配。 */

/**
 * 把区域输出边界附加到 Planetiler 参数。
 *
 * @param {string[]} args 已构造的 Planetiler 参数
 * @param {string | undefined} bounds `minLon,minLat,maxLon,maxLat`
 * @returns {string[]} 不修改入参的新参数列表
 */
export function withPlanetilerBounds(args, bounds) {
  if (!bounds) return [...args]
  return [...args, `--bounds=${bounds}`]
}

/** 把可选地图能力参数传递给 manifest 提取器。 */
export function withCapabilityArgs(args, options) {
  const next = [...args]
  for (const name of [
    'style-profiles',
    'vector-layers',
    'terrain-format',
    'terrain-path',
    'terrain-min-zoom',
    'terrain-max-zoom',
  ]) {
    if (options[name] === undefined || options[name] === null) continue
    next.push(`--${name}`, String(options[name]))
  }
  return next
}
