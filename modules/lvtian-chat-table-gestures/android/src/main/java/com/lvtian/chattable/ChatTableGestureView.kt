package com.lvtian.chattable

import android.content.Context
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.HorizontalScrollView
import com.facebook.react.uimanager.events.NativeGestureUtil
import com.lvtian.chattable.TableDrag.Axis
import kotlin.math.abs

class ChatTableGestureView(context: Context) : ViewGroup(context) {
  internal var isViewport = false
  private var touchingTable = false
  private val config = ViewConfiguration.get(context)
  private var target: HorizontalScrollView? = null
  private var drag: TableDrag? = null
  private var velocity: VelocityTracker? = null

  // 子节点的尺寸和位置由 React Native 布局，保留原生 Markdown 的测量结果。
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = Unit

  // 气泡使用 Android 已转换好的局部坐标命中表格，避免手动换算倒序列表和气泡动画。
  private fun dispatchBubbleTouch(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      touchingTable = false
      val table = findScrollableTable(this, event.x, event.y)
      if (table != null) {
        var host = parent
        while (host is View) {
          if (host is ChatTableGestureView && host.isViewport) {
            host.target = table
            touchingTable = true
            break
          }
          host = host.parent
        }
      }
    }
    val handled = super.dispatchTouchEvent(event)
    val tracked = touchingTable
    if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
      touchingTable = false
    }
    return tracked || handled
  }

  override fun requestDisallowInterceptTouchEvent(disallowIntercept: Boolean) {
    // 链接按下或按停横向惯性时，表格子控件也可能提前禁止列表拦截。
    if (!touchingTable) super.requestDisallowInterceptTouchEvent(disallowIntercept)
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (!isViewport) return dispatchBubbleTouch(event)

    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      reset()
      // 正常分发给列表和单元格。只有命中宽表的气泡才会在分发过程中登记 target。
      val handled = super.dispatchTouchEvent(event)
      if (target == null) return handled
      drag = TableDrag(event.x, event.y, config.scaledTouchSlop)
      velocity = VelocityTracker.obtain().apply { addMovement(event) }
      return true
    }

    val gesture = drag ?: return super.dispatchTouchEvent(event)
    val table = target ?: return super.dispatchTouchEvent(event)
    velocity?.addMovement(event)
    if (event.actionMasked == MotionEvent.ACTION_MOVE) {
      val pending = gesture.axis == Axis.PENDING
      val delta = gesture.move(event.x, event.y)
      // 在列表之前判断，竖滑越过阈值的这次 MOVE 也必须原样交给列表。
      if (gesture.axis == Axis.VERTICAL) reset()
      if (gesture.axis != Axis.HORIZONTAL) return super.dispatchTouchEvent(event)
      if (pending) {
        cancelChild(event)
        parent?.requestDisallowInterceptTouchEvent(true)
        NativeGestureUtil.notifyNativeGestureStarted(this, event)
      }
      table.scrollBy(delta, 0)
      return true
    }

    val horizontal = gesture.axis == Axis.HORIZONTAL
    when (event.actionMasked) {
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> {
        if (horizontal) {
          if (event.actionMasked == MotionEvent.ACTION_UP) {
            velocity?.let {
              it.computeCurrentVelocity(1000, config.scaledMaximumFlingVelocity.toFloat())
              val speed = -it.xVelocity.toInt()
              if (abs(speed) >= config.scaledMinimumFlingVelocity) table.fling(speed)
            }
          }
          NativeGestureUtil.notifyNativeGestureEnded(this, event)
        }
        reset()
      }
    }
    return horizontal || super.dispatchTouchEvent(event)
  }

  private fun cancelChild(event: MotionEvent) {
    val cancel = MotionEvent.obtain(event)
    try {
      cancel.action = MotionEvent.ACTION_CANCEL
      super.dispatchTouchEvent(cancel)
    } finally {
      cancel.recycle()
    }
  }

  private fun reset() {
    if (drag?.axis == Axis.HORIZONTAL) parent?.requestDisallowInterceptTouchEvent(false)
    velocity?.recycle()
    velocity = null
    drag = null
    target = null
  }

  override fun onDetachedFromWindow() {
    touchingTable = false
    reset()
    super.onDetachedFromWindow()
  }

  // 只检查触点所在的分支。表格内是网格容器，代码块内是文本，避免依赖第三方类名。
  private fun findScrollableTable(group: ViewGroup, x: Float, y: Float): HorizontalScrollView? {
    for (index in group.childCount - 1 downTo 0) {
      val child = group.getChildAt(index) as? ViewGroup ?: continue
      val localX = x + group.scrollX - child.x
      val localY = y + group.scrollY - child.y
      if (child.visibility != View.VISIBLE || localX < 0 || localY < 0 ||
        localX >= child.width || localY >= child.height) continue
      if (child is HorizontalScrollView) {
        if (child.getChildAt(0) is ViewGroup &&
          (child.canScrollHorizontally(-1) || child.canScrollHorizontally(1))) return child
      } else {
        findScrollableTable(child, localX, localY)?.let { return it }
      }
    }
    return null
  }
}
