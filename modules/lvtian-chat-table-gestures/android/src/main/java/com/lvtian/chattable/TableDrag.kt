package com.lvtian.chattable

import kotlin.math.abs
import kotlin.math.roundToInt

/** 每次按下创建一次。超过系统阈值后锁定主方向，滑到边界也不改变方向。 */
internal class TableDrag(private val startX: Float, private val startY: Float, private val slop: Int) {
  enum class Axis { PENDING, HORIZONTAL, VERTICAL }

  var axis = Axis.PENDING
    private set
  private var lastX = startX

  fun move(x: Float, y: Float): Int {
    if (axis == Axis.PENDING) {
      val dx = x - startX
      val dy = y - startY
      if (maxOf(abs(dx), abs(dy)) <= slop) return 0
      if (abs(dx) <= abs(dy)) {
        axis = Axis.VERTICAL
        return 0
      }
      axis = Axis.HORIZONTAL
      lastX += if (dx > 0) slop else -slop
    }
    if (axis != Axis.HORIZONTAL) return 0
    // 系统滚动控件负责限制边界。逐次计算位移，使滑到边缘后反向立即生效。
    val delta = (lastX - x).roundToInt()
    lastX -= delta
    return delta
  }
}
