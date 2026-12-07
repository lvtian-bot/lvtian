package com.lvtian.scrolledge

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Shader
import android.view.View
import com.facebook.react.uimanager.PointerEvents
import com.facebook.react.uimanager.ReactPointerEventsView
import eightbitlab.com.blurview.BlurTarget
import eightbitlab.com.blurview.BlurView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import kotlin.math.roundToInt

class ScrollEdgeModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("LvtianScrollEdge")
    View(ScrollEdgeView::class) {
      Prop("edgeHeight") { view: ScrollEdgeView, dp: Double -> view.setEdgeHeight(dp) }
      GroupView<ScrollEdgeView> {
        AddChildView { parent, child: View, index -> parent.target.addView(child, index) }
        GetChildCount { it.target.childCount }
        GetChildViewAt { parent, index -> parent.target.getChildAt(index) }
        RemoveChildViewAt { parent, index -> parent.target.removeViewAt(index) }
        RemoveChildView { parent, child: View -> parent.target.removeView(child) }
      }
    }
  }
}

class ScrollEdgeView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  // Yoga owns the list's layout. Only the two native siblings are laid out here.
  val target: BlurTarget = object : BlurTarget(context) {
    override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) = Unit
    override fun onMeasure(w: Int, h: Int) = setMeasuredDimension(MeasureSpec.getSize(w), MeasureSpec.getSize(h))
  }
  private val blur = FadingBlurView(context)
  private var edgeHeightPx = 0

  init {
    addView(target)
    addView(blur)
    blur.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    // BlurView multiplies the radius by the sample scale. Keep it consistent across densities.
    val sampleScale = 4f
    val radius = (16f * resources.displayMetrics.density / sampleScale).coerceAtMost(25f)
    blur.setupWith(target, sampleScale, false).setBlurRadius(radius)
    blur.visibility = View.GONE
    blur.setBlurEnabled(false)
  }

  fun setEdgeHeight(dp: Double) {
    edgeHeightPx = (dp * resources.displayMetrics.density).roundToInt().coerceAtLeast(0)
    layoutBlur()
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    target.measure(exact(width), exact(height))
    target.layout(0, 0, width, height)
    layoutBlur()
  }

  private fun layoutBlur() {
    val h = edgeHeightPx.coerceAtMost(height)
    val visible = h > 0
    if (visible != (blur.visibility == View.VISIBLE)) {
      blur.visibility = if (visible) View.VISIBLE else View.GONE
      blur.setBlurEnabled(visible)
    }
    blur.measure(exact(width), exact(h))
    blur.layout(0, 0, width, h)
  }

  private fun exact(size: Int) = MeasureSpec.makeMeasureSpec(size, MeasureSpec.EXACTLY)
}

private class FadingBlurView(context: Context) : BlurView(context), ReactPointerEventsView {
  override val pointerEvents = PointerEvents.NONE

  private val mask = Paint().apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN) }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    mask.shader = if (h == 0) null else LinearGradient(
      0f, 0f, 0f, h.toFloat(), intArrayOf(Color.BLACK, Color.BLACK, Color.TRANSPARENT),
      floatArrayOf(0f, 0.35f, 1f), Shader.TileMode.CLAMP
    )
  }

  override fun draw(canvas: Canvas) {
    val layer = canvas.saveLayer(0f, 0f, width.toFloat(), height.toFloat(), null)
    super.draw(canvas)
    canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), mask)
    canvas.restoreToCount(layer)
  }
}
