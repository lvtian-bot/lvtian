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
import androidx.core.graphics.ColorUtils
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
      Prop("edgeHeight") { view: ScrollEdgeView, dp: Double -> view.edgeHeight = dp }
      Prop("statusBarColor") { view: ScrollEdgeView, color: Int? -> view.statusBarColor = color }
      Prop("statusBarHeight") { view: ScrollEdgeView, dp: Double? -> view.statusBarHeight = dp ?: 0.0 }
      OnViewDidUpdateProps { view: ScrollEdgeView -> view.layoutBlur() }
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
  private var blurEnabled = false
  var edgeHeight = 0.0
  var statusBarColor: Int? = null
  var statusBarHeight = 0.0

  init {
    addView(target)
    addView(blur)
    blur.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    blur.setupWith(target, BLUR_SAMPLE_SCALE, false).setBlurRadius(blurRadius(16f))
    blur.visibility = View.GONE
    blur.setBlurEnabled(false)
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    target.measure(exact(width), exact(height))
    target.layout(0, 0, width, height)
    layoutBlur()
  }

  fun layoutBlur() {
    val edge = minOf(toPixels(edgeHeight), height)
    val color = statusBarColor
    val statusBar = toPixels(statusBarHeight)
    val h = if (color == null) edge else minOf(edge, statusBar + toPixels(48.0))
    val visible = h > 0
    val needsBlur = visible && (color == null || h > statusBar)
    val radius = if (color == null) 16f else 6f

    blur.visibility = if (visible) View.VISIBLE else View.GONE
    if (needsBlur != blurEnabled) {
      blurEnabled = needsBlur
      blur.setBlurEnabled(needsBlur)
    }
    blur.setShade(color, statusBar, blurRadius(radius))
    blur.measure(exact(width), exact(h))
    blur.layout(0, 0, width, h)
  }

  private fun blurRadius(dp: Float): Float {
    // BlurView applies the radius to its downscaled snapshot.
    return (dp * resources.displayMetrics.density / BLUR_SAMPLE_SCALE).coerceAtMost(25f)
  }

  private fun toPixels(dp: Double) = (dp * resources.displayMetrics.density).roundToInt().coerceAtLeast(0)

  private fun exact(size: Int) = MeasureSpec.makeMeasureSpec(size, MeasureSpec.EXACTLY)

  private companion object {
    const val BLUR_SAMPLE_SCALE = 4f
  }
}

private class FadingBlurView(context: Context) : BlurView(context), ReactPointerEventsView {
  override val pointerEvents = PointerEvents.NONE

  private val mask = Paint().apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN) }
  private val shade = Paint()
  private var shadeColor: Int? = null
  private var statusBarHeight = 0
  private var appliedRadius = 0f

  fun setShade(color: Int?, statusBarHeight: Int, radius: Float) {
    if (appliedRadius != radius) {
      appliedRadius = radius
      setBlurRadius(radius)
    }
    if (shadeColor == color && this.statusBarHeight == statusBarHeight) return
    shadeColor = color
    this.statusBarHeight = statusBarHeight
    updateGradients(height)
    invalidate()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    updateGradients(h)
  }

  private fun updateGradients(height: Int) {
    val bottom = height.toFloat()
    val color = shadeColor
    val top = statusBarHeight.toFloat()
    shade.shader = null
    if (color != null) shade.color = color
    if (height == 0 || (color != null && height <= statusBarHeight)) {
      mask.shader = null
      return
    }
    if (color == null) {
      mask.shader = LinearGradient(
        0f, 0f, 0f, bottom, intArrayOf(Color.BLACK, Color.BLACK, Color.TRANSPARENT),
        floatArrayOf(0f, 0.35f, 1f), Shader.TileMode.CLAMP
      )
      return
    }
    mask.shader = LinearGradient(
      0f, top, 0f, bottom, Color.BLACK, Color.TRANSPARENT, Shader.TileMode.CLAMP
    )
    shade.alpha = 255
    shade.shader = LinearGradient(
      0f, top, 0f, bottom,
      intArrayOf(
        color,
        ColorUtils.setAlphaComponent(color, Color.alpha(color) / 8),
        ColorUtils.setAlphaComponent(color, 0)
      ),
      floatArrayOf(0f, 0.7f, 1f), Shader.TileMode.CLAMP
    )
  }

  override fun draw(canvas: Canvas) {
    val right = width.toFloat()
    val bottom = height.toFloat()
    if (mask.shader != null) {
      val layer = canvas.saveLayer(0f, 0f, right, bottom, null)
      super.draw(canvas)
      canvas.drawRect(0f, 0f, right, bottom, mask)
      canvas.restoreToCount(layer)
    }
    if (shadeColor != null) canvas.drawRect(0f, 0f, right, bottom, shade)
  }
}
