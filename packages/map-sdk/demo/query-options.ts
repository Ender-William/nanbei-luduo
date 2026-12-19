/** 解析 demo 查询参数中的可选整数，空值和未提供值都保持未设置。 */
export function optionalInteger(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) ? parsed : undefined
}
