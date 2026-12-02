/** 合并同模式且顶点区间连续的独立图元，减少 WebGL draw call。 */

export interface DrawCommand {
  mode: number
  first: number
  count: number
  kind: 'point' | 'line' | 'polygon'
  /** 合并前对应的图元数量，用于保持统计语义。 */
  drawables: number
  /** LINE_STRIP 批次在索引缓冲中的起点。 */
  indexFirst?: number
  /** LINE_STRIP 批次的索引数量；存在时走 drawElements。 */
  indexCount?: number
}

export function coalesceDrawCommands(
  commands: readonly DrawCommand[],
): DrawCommand[] {
  const merged: DrawCommand[] = []
  for (const command of commands) {
    const previous = merged[merged.length - 1]
    if (previous && canMerge(previous, command)) {
      previous.count += command.count
      previous.drawables += command.drawables
      continue
    }
    merged.push({ ...command })
  }
  return merged
}

export interface LineRange {
  first: number
  count: number
}

/**
 * 把多个 LINE_STRIP 环拼成一个索引序列，用固定重启索引分隔。
 * 重启索引不会绘制连接线，视觉上等同于逐环 drawArrays。
 */
export function buildLineRun(
  ranges: readonly LineRange[],
): { indices: Uint32Array; drawables: number } {
  const indices: number[] = []
  let drawables = 0
  for (const range of ranges) {
    if (range.count <= 0) continue
    if (drawables > 0) indices.push(0xFFFFFFFF)
    for (let offset = 0; offset < range.count; offset += 1) {
      indices.push(range.first + offset)
    }
    drawables += 1
  }
  return { indices: Uint32Array.from(indices), drawables }
}

function canMerge(previous: DrawCommand, next: DrawCommand): boolean {
  // 线段使用 LINE_STRIP；合批会把前一段终点与下一段起点错误连接。
  if (previous.kind === 'line' || next.kind === 'line') return false
  return previous.kind === next.kind
    && previous.mode === next.mode
    && previous.first + previous.count === next.first
}
