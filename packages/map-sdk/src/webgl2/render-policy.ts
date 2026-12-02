/** 交互期间瓦片几何准备的节流策略。 */

const INTERACTION_PREPARE_COOLDOWN_MS = 300

/**
 * 交互中每次准备后暂停 300ms，停止交互后立即恢复逐帧准备。
 *
 * @param interactionActive 当前是否处于平移/缩放尾帧
 * @returns 下一次允许准备的冷却毫秒数
 */
export function interactionPrepareCooldownMs(
  interactionActive: boolean,
): number {
  return interactionActive ? INTERACTION_PREPARE_COOLDOWN_MS : 0
}
