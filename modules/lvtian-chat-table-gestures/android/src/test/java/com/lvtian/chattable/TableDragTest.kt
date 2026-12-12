package com.lvtian.chattable

import com.lvtian.chattable.TableDrag.Axis
import org.junit.Assert.assertEquals
import org.junit.Test

class TableDragTest {
  private val drag = TableDrag(100f, 50f, 8)

  @Test fun tapAndSmallMotionStayAvailableForLongPress() {
    assertEquals(0, drag.move(92f, 55f))
    assertEquals(0, drag.move(102f, 48f))
    assertEquals(Axis.PENDING, drag.axis)
  }

  @Test fun horizontalWinsEvenWhenBothThresholdsArePassedInOneMove() {
    assertEquals(19, drag.move(73f, 61f))
    assertEquals(Axis.HORIZONTAL, drag.axis)
    assertEquals(7, drag.move(66f, 130f))
    assertEquals(Axis.HORIZONTAL, drag.axis)
  }

  @Test fun verticalAndDiagonalGesturesGoToChat() {
    for (x in listOf(109f, 112f)) {
      val vertical = TableDrag(100f, 50f, 8)
      assertEquals(0, vertical.move(x, 38f))
      assertEquals(Axis.VERTICAL, vertical.axis)
      assertEquals(0, vertical.move(171f, 35f))
    }
  }

  @Test fun reversalAtEdgeRespondsImmediately() {
    assertEquals(-12, drag.move(120f, 50f))
    assertEquals(-30, drag.move(150f, 60f))
    assertEquals(3, drag.move(147f, 70f))
  }

  @Test fun slowDragRetainsSubpixelDeltas() {
    val offsets = (1..100).sumOf { drag.move(100f - it * 0.25f, 50f) }
    assertEquals(17, offsets)
  }
}
