package app.panda.tv.ui

import android.content.Context
import android.graphics.Canvas
import android.graphics.Typeface
import android.os.SystemClock
import android.util.Log
import android.view.Choreographer
import android.view.View
import androidx.media3.common.Player
import app.panda.tv.model.MediaItem
import app.panda.tv.playback.DanmuBuffer
import app.panda.tv.playback.DanmuClock
import app.panda.tv.playback.DanmuTrack
import app.panda.tv.tvbox.TvBoxJsRuntime
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.roundToLong

internal enum class DanmuMode(val label: String) {
    OFF("关闭"), LIGHT("精简 · 上方四分之一")
}

internal enum class DanmuSize(val label: String, val sp: Float) {
    SMALL("小号", 15f),
    STANDARD("标准", 18f),
    LARGE("大号", 22f),
    EXTRA_LARGE("特大号", 26f),
}

internal class DanmuView(
    ctx: Context,
    private val scope: CoroutineScope,
    private val player: () -> Player?,
    private val changed: () -> Unit,
    private val noticeBand: () -> IntRange? = { null },
) : View(ctx) {
    private val prefs = ctx.getSharedPreferences("danmu", Context.MODE_PRIVATE)

    var mode = when (prefs.getString("mode", null)) {
        DanmuMode.LIGHT.name, "STANDARD" -> DanmuMode.LIGHT
        else -> DanmuMode.OFF
    }
        private set
    var size = DanmuSize.entries.firstOrNull { it.name == prefs.getString("size", null) }
        ?: DanmuSize.LARGE
        private set
    private val typeface = Typeface.createFromAsset(ctx.assets, "fonts/NotoSansSC-Regular.ttf")
    private val outlineWidth = Theme.dp(ctx, 1).toFloat().coerceAtLeast(1f)
    private val shadowRadius = Theme.dp(ctx, 2).toFloat()
    private val shadowDy = Theme.dp(ctx, 1).toFloat() * 0.5f
    private var textSizePx = Theme.sp(ctx, size.sp).toFloat()
    private val textCache = DanmuTextCacheStuffer(
        typeface,
        outlineWidth,
        shadowRadius,
        shadowDy,
        spriteCacheSizeKb(),
    )
    private var lineHeight = textSizePx * 1.5f
    private val inset = Theme.metrics(ctx).safeV.coerceAtLeast(Theme.dp(ctx, 20))
    private val contentClock = DanmuClock()
    private val choreographer = Choreographer.getInstance()
    private var framePosted = false
    private var frameNowMs = 0.0
    private val frameCallback = Choreographer.FrameCallback { frameTimeNanos ->
        framePosted = false
        val video = player()
        if (video?.isPlaying != true || !canAnimate(video)) return@FrameCallback
        val next = contentClock.atExact(frameTimeNanos, video.playbackParameters.speed)
        frameNowMs = maxOf(frameNowMs, next)
        invalidate()
        postFrame()
    }
    private var controlsVisible = true
    private var laneCount = 0
    private var current: Pair<String, Int>? = null
    private var query: Map<String, Any?> = emptyMap()
    private var buffer = DanmuBuffer()
    private var positionMs = 0L
    private val requests = DanmuRequest(scope, changed)
    private var runtime: TvBoxJsRuntime? = null
    private var warmup: Job? = null
    private var prewarmJob: Job? = null
    private var prewarmCoverageUntil = Long.MIN_VALUE
    private var renderer: DanmuDfmRenderer? = null
    val status: String get() {
        val result = buffer.at(positionMs)
        return when {
            mode == DanmuMode.OFF -> "已关闭"
            current == null -> "播放后自动匹配"
            requests.loading == DanmuBuffer.start(positionMs) -> "正在匹配弹幕…"
            buffer.willRetry(positionMs) -> "暂未获取到弹幕，即将重试"
            result == null -> "弹幕加载失败，可重新匹配"
            result.comments.isNotEmpty() -> "${result.platform.orEmpty()}  ·  本段 ${result.comments.size} 条"
            result.hasCandidates -> "当前时段暂无弹幕"
            else -> "暂无匹配的弹幕"
        }
    }

    fun choose(value: DanmuMode) {
        mode = value
        prefs.edit().putString("mode", value.name).apply()
        if (value == DanmuMode.OFF) {
            clear()
            releaseRuntime()
        } else {
            prepare()
            resetLanes()
        }
        changed()
    }

    fun chooseSize(value: DanmuSize) {
        if (size == value) return
        size = value
        prefs.edit().putString("size", value.name).apply()
        textSizePx = Theme.sp(context, value.sp).toFloat()
        lineHeight = textSizePx * 1.5f
        prewarmJob?.cancel()
        prewarmJob = null
        prewarmCoverageUntil = Long.MIN_VALUE
        textCache.clearAll()
        if (mode != DanmuMode.OFF) resetLanes()
        changed()
    }

    fun showControls(visible: Boolean) {
        controlsVisible = visible
        animate().cancel()
        if (visible) {
            stopFrame()
            animate().alpha(0f).setDuration(140L).withEndAction {
                if (controlsVisible) invalidate()
            }.start()
        } else {
            syncClock()
            if (renderer != null) visibility = VISIBLE
            animate().alpha(1f).setDuration(160L).start()
            postFrame()
            invalidate()
        }
    }

    fun onPlaybackState(playing: Boolean, positionMs: Long) {
        if (playing) {
            updatePosition(positionMs, forceSync = true)
            postFrame()
        } else {
            stopFrame()
        }
        invalidate()
    }

    fun prepare() {
        if (mode == DanmuMode.OFF || runtime != null) return
        val engine = TvBoxJsRuntime(context.applicationContext)
        runtime = engine
        warmup = scope.launch {
            val startedAt = SystemClock.elapsedRealtime()
            try {
                withContext(Dispatchers.IO) { engine.danmuWarmup() }
                Log.i(TAG, "[danmu] runtime ready elapsedMs=${SystemClock.elapsedRealtime() - startedAt}")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (runtime === engine) {
                    runtime = null
                    engine.close()
                }
            } finally {
                if (runtime === engine) warmup = null
            }
        }
    }

    fun load(item: MediaItem, episode: Int, retry: Boolean = false) {
        if (mode == DanmuMode.OFF) return
        prepare()
        val key = item.id to episode
        if (current == key && !retry) {
            updatePosition(player()?.currentPosition ?: 0L)
            return
        }
        clear()
        current = key
        query = mapOf(
            "workId" to item.id, "title" to item.title, "originalTitle" to item.originalTitle,
            "type" to item.type.wire, "year" to item.year, "episode" to episode,
            "episodeTitle" to item.episodeTitles?.getOrNull(episode - 1),
        ).filterValues { it != null }
        updatePosition(player()?.currentPosition ?: 0L, forceSync = true)
    }

    fun updatePosition(position: Long, forceSync: Boolean = false) {
        if (current == null) return
        val previousPosition = positionMs
        val old = DanmuBuffer.start(positionMs)
        positionMs = position.coerceAtLeast(0L)
        val jumped = positionMs < previousPosition - 1_500L || positionMs > previousPosition + 3_000L
        if (jumped) {
            prewarmJob?.cancel()
            prewarmJob = null
            prewarmCoverageUntil = Long.MIN_VALUE
        }
        val video = player()
        val speed = video?.playbackParameters?.speed ?: 1f
        frameNowMs = if (forceSync || jumped || video?.isPlaying != true) {
            contentClock.syncExact(positionMs, System.nanoTime(), speed)
        } else {
            contentClock.observeExact(positionMs, System.nanoTime(), speed)
        }
        if (jumped) renderer?.resetAt(frameNowMs.roundToLong())
        val start = DanmuBuffer.start(positionMs)
        if (old != start) changed()
        schedulePrewarm()
        val target = buffer.next(positionMs, player()?.duration ?: 0L, SystemClock.elapsedRealtime())
        if (requests.loading == target) return
        if (requests.loading != null) requests.cancel()
        if (target == null) return
        val engine = runtime ?: TvBoxJsRuntime(context.applicationContext).also { runtime = it }
        val request = query + mapOf(
            "candidateId" to buffer.candidateFor(target),
            "range" to mapOf("startMs" to target, "endMs" to target + DanmuBuffer.WINDOW_MS),
        )
        val startedAt = SystemClock.elapsedRealtime()
        Log.i(TAG, "[danmu] request start rangeStartMs=$target")
        requests.start(
            target,
            isCurrent = { runtime === engine },
            fetch = {
                withContext(Dispatchers.IO) { DanmuTrack.parse(engine.danmu(request)) }
            },
        ) { result ->
            buffer.store(target, result, SystemClock.elapsedRealtime())
            Log.i(
                TAG,
                "[danmu] request done rangeStartMs=$target elapsedMs=${SystemClock.elapsedRealtime() - startedAt} " +
                    "comments=${result?.comments?.size ?: -1} candidates=${result?.hasCandidates == true}",
            )
            syncTimelineComments()
        }
    }

    fun clear() {
        current = null
        requests.cancel()
        stopFrame()
        prewarmJob?.cancel()
        prewarmJob = null
        prewarmCoverageUntil = Long.MIN_VALUE
        query = emptyMap()
        buffer = DanmuBuffer()
        renderer?.release()
        renderer = null
        contentClock.clear()
        frameNowMs = 0.0
        textCache.clearAll()
        visibility = GONE
    }

    fun release() {
        clear()
        releaseRuntime()
    }

    private fun releaseRuntime() {
        warmup?.cancel()
        warmup = null
        runtime?.close()
        runtime = null
    }

    private fun resetLanes() {
        renderer?.release()
        renderer = null
        val comments = buffer.comments()
        val lanes = DanmuDfmPolicy.laneCount(height, inset, lineHeight)
        laneCount = lanes
        if (lanes > 0 && width > 0 && comments.isNotEmpty()) {
            val metrics = resources.displayMetrics
            renderer = DanmuDfmRenderer(
                width = width,
                height = height,
                inset = inset,
                lineHeight = lineHeight,
                lanes = lanes,
                textSizePx = textSizePx,
                typeface = typeface,
                stuffer = textCache,
                density = metrics.density,
                densityDpi = metrics.densityDpi,
                scaledDensity = resources.configuration.fontScale * metrics.density,
                initialComments = comments,
            )
        }
        visibility = if (renderer != null) VISIBLE else INVISIBLE
        alpha = if (controlsVisible) 0f else 1f
        if (renderer != null) postFrame() else stopFrame()
        schedulePrewarm(force = true)
        invalidate()
    }

    private fun syncTimelineComments() {
        val comments = buffer.comments()
        val lanes = DanmuDfmPolicy.laneCount(height, inset, lineHeight)
        val existing = renderer
        if (existing != null && lanes > 0 && lanes == laneCount && width > 0 && comments.isNotEmpty()) {
            existing.updateComments(comments)
            visibility = VISIBLE
            postFrame()
            schedulePrewarm(force = true)
            invalidate()
            return
        }
        resetLanes()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) = resetLanes()

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        postFrame()
    }

    override fun onDetachedFromWindow() {
        stopFrame()
        textCache.clearAll()
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        if ((controlsVisible && alpha <= 0.01f) || width == 0) return
        val video = player() ?: return
        val currentRenderer = renderer ?: return
        currentRenderer.draw(canvas, frameNowMs.roundToLong(), noticeBand())
        if (video.isPlaying && !controlsVisible) postFrame()
    }

    private fun schedulePrewarm(force: Boolean = false) {
        if (current == null || renderer == null || height == 0) return
        val endMs = positionMs + PREWARM_AHEAD_MS
        if (!force && endMs <= prewarmCoverageUntil) return
        if (!force && prewarmJob?.isActive == true) return
        if (force) prewarmJob?.cancel()
        val source = current ?: return
        val sizePx = textSizePx
        val startMs = (positionMs - 500L).coerceAtLeast(0L)
        val comments = buffer.commentsBetween(if (force) startMs else maxOf(startMs, prewarmCoverageUntil), endMs)
        prewarmCoverageUntil = endMs
        if (comments.isEmpty()) return
        prewarmJob = scope.launch(Dispatchers.Default) {
            for (comment in comments) {
                if (!isActive || current !== source) return@launch
                textCache.prewarm(comment.text, comment.color, sizePx)
            }
        }
    }

    private fun canAnimate(video: Player): Boolean =
        isAttachedToWindow && !controlsVisible && visibility == VISIBLE && renderer != null && video.isPlaying

    private fun postFrame() {
        if (framePosted || !isAttachedToWindow || controlsVisible || renderer == null) return
        if (player()?.isPlaying != true) return
        framePosted = true
        choreographer.postFrameCallback(frameCallback)
    }

    private fun stopFrame() {
        if (!framePosted) return
        framePosted = false
        choreographer.removeFrameCallback(frameCallback)
    }

    private fun syncClock() {
        val video = player() ?: return
        positionMs = video.currentPosition.coerceAtLeast(0L)
        frameNowMs = contentClock.syncExact(positionMs, System.nanoTime(), video.playbackParameters.speed)
        schedulePrewarm()
    }

    private fun spriteCacheSizeKb(): Int {
        val quarterHeapKb = (Runtime.getRuntime().maxMemory() / 4096L).toInt()
        return minOf(8 * 1024, quarterHeapKb).coerceAtLeast(2 * 1024)
    }

    private companion object {
        const val TAG = "PandaTV"
        const val PREWARM_AHEAD_MS = 8_000L
    }
}
