package app.panda.tv.ui

import android.content.Context
import android.graphics.Canvas
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import app.panda.tv.model.Copy

/** Redraw a fixed viewport above the video surface, including the trailing edge of long notices. */
internal class SourceNoticeView(ctx: Context) : FrameLayout(ctx) {
    private var scrolling = TvMotion.enabled(ctx)
    private val message = Theme.label(ctx, Copy.Player.SOURCE_AD_NOTICE, sp = 20f, maxLines = 0)
    private val banner = LinearLayout(ctx).apply {
        gravity = Gravity.CENTER_VERTICAL
        setPadding(Theme.dp(ctx, 8), Theme.dp(ctx, 4), Theme.dp(ctx, 12), Theme.dp(ctx, 4))
        background = Theme.box(Theme.GLASS_STRONG, Theme.LINE_2, radiusDp = 999, ctx = ctx)
        val badge = FrameLayout(ctx).apply {
            background = Theme.box(Theme.CINNABAR_SOFT, radiusDp = 999, ctx = ctx)
            val size = Theme.dp(ctx, 20)
            addView(TvIconView(ctx, TvIcon.ALERT, Theme.CINNABAR_400), LayoutParams(size, size, Gravity.CENTER))
        }
        val size = Theme.dp(ctx, 28)
        addView(badge, LinearLayout.LayoutParams(size, size).apply { rightMargin = Theme.dp(ctx, 8) })
        addView(message)
    }
    private var elapsedMs = 0L
    private var startedAt: Long? = null
    private var running = false
    private var paused = false

    init {
        visibility = INVISIBLE
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        addView(banner, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, Gravity.START or Gravity.TOP))
    }

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val available = (MeasureSpec.getSize(widthMeasureSpec) - Theme.dp(context, 48)).coerceAtLeast(0)
        val widthSpec = if (scrolling) MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
            else MeasureSpec.makeMeasureSpec(available, MeasureSpec.AT_MOST)
        banner.measure(widthSpec, heightMeasureSpec)
        setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), banner.measuredHeight)
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        val x = if (scrolling) 0 else (width - banner.measuredWidth) / 2
        banner.layout(x, 0, x + banner.measuredWidth, banner.measuredHeight)
    }

    fun start() {
        scrolling = TvMotion.enabled(context)
        message.setSingleLine(scrolling)
        requestLayout()
        elapsedMs = 0L
        startedAt = null
        running = true
        paused = false
        visibility = VISIBLE
        invalidate()
    }

    fun pause() {
        if (!running || paused) return
        startedAt?.let { elapsedMs += (SystemClock.uptimeMillis() - it).coerceAtLeast(0L) }
        startedAt = null
        paused = true
        invalidate()
    }

    fun resume() {
        if (!running || !paused) return
        paused = false
        startedAt = null
        invalidate()
    }

    fun stop() {
        running = false
        paused = false
        elapsedMs = 0L
        startedAt = null
        visibility = INVISIBLE
    }

    override fun dispatchDraw(canvas: Canvas) {
        if (!running || width <= 0 || banner.width <= 0) {
            if (running && !paused) postInvalidateOnAnimation()
            return
        }
        val now = SystemClock.uptimeMillis()
        val duration = if (scrolling) 15_000L else 8_000L
        if (!paused && startedAt == null) {
            startedAt = now
            if (!scrolling) postInvalidateDelayed((duration - elapsedMs).coerceAtLeast(0L))
        }
        val elapsed = elapsedMs + (startedAt?.let { (now - it).coerceAtLeast(0L) } ?: 0L)
        if (elapsed >= duration) {
            stop()
            return
        }
        if (!scrolling) return super.dispatchDraw(canvas)
        val fraction = elapsed.toFloat() / duration
        val checkpoint = canvas.save()
        canvas.translate(width - (width + banner.width) * fraction, 0f)
        super.dispatchDraw(canvas)
        canvas.restoreToCount(checkpoint)
        if (!paused) postInvalidateOnAnimation()
    }
}
