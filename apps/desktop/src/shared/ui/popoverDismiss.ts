/**
 * 只有滚动容器包着触发元素（或整个文档在滚）时，定位浮层才跟着漂移需要收起。
 * 旁边的同步歌词自动滚动或另一块独立列表滚动不应把当前菜单关掉。
 */
export function shouldDismissOnScroll(
  target: EventTarget | null,
  panel: Node | null,
  trigger: Node | null | undefined,
): boolean {
  if (panel && target instanceof Node && panel.contains(target)) return false
  if (target === window || target === document) return true
  if (trigger) return trigger.isConnected === false || (target instanceof Node && target.contains(trigger))
  return true
}
