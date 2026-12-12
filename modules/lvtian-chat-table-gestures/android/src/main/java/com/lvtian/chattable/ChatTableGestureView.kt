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
  private val config = ViewConfiguration.get(context)
  private var target: HorizontalScrollView? = null
  private var drag: TableDrag? = null
  private var velocity: VelocityTracker? = null

  // 子节点的尺寸和位置由 React Native 布局，保留原生 Markdown 的测量结果。
  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) = Unit

  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      reset()
      val table = findScrollableTable(this, event.x, event.y) ?: return super.dispatchTouchEvent(event)
      // 先让单元格正常接收点击、长按，让滚动控件停止上一次惯性滑动。
      super.dispatchTouchEvent(event)
      target = table
      drag = TableDrag(event.x, event.y, config.scaledTouchSlop)
      velocity = VelocityTracker.obtain().apply { addMovement(event) }
      // 父列表在子节点之前检查 MOVE，必须从 DOWN 起保护第一次方向判断。
      parent?.requestDisallowInterceptTouchEvent(true)
      return true
    }

    val gesture = drag ?: return super.dispatchTouchEvent(event)
    val table = target ?: return super.dispatchTouchEvent(event)
    velocity?.addMovement(event)
    when (event.actionMasked) {
      MotionEvent.ACTION_MOVE -> {
        val pending = gesture.axis == Axis.PENDING
        val delta = gesture.move(event.x, event.y)
        if (gesture.axis == Axis.PENDING) {
          super.dispatchTouchEvent(event)
          return true
        }
        if (pending) {
          cancelChild(event)
          if (gesture.axis == Axis.VERTICAL) {
            // 列表已收到原始 DOWN，下一次 MOVE 可自然接手。
            reset()
            return true
          }
          parent?.requestDisallowInterceptTouchEvent(true)
          NativeGestureUtil.notifyNativeGestureStarted(this, event)
        }
        table.scrollBy(delta, 0)
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> {
        if (gesture.axis == Axis.HORIZONTAL) {
          if (event.actionMasked == MotionEvent.ACTION_UP) {
            velocity?.let {
              it.computeCurrentVelocity(1000, config.scaledMaximumFlingVelocity.toFloat())
              val speed = -it.xVelocity.toInt()
              if (abs(speed) >= config.scaledMinimumFlingVelocity) table.fling(speed)
            }
          }
          NativeGestureUtil.notifyNativeGestureEnded(this, event)
        } else if (event.actionMasked == MotionEvent.ACTION_POINTER_DOWN) {
          cancelChild(event)
        } else {
          super.dispatchTouchEvent(event)
        }
        reset()
      }
    }
    return true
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
    if (drag != null) parent?.requestDisallowInterceptTouchEvent(false)
    velocity?.recycle()
    velocity = null
    drag = null
    target = null
  }

  override fun onDetachedFromWindow() {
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
