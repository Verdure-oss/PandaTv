package app.panda.tv.playback

import app.panda.tv.model.Json
import kotlin.math.roundToLong

internal data class DanmuComment(val atMs: Long, val mode: Int, val color: Int, val text: String)

internal data class DanmuTrack(
    val platform: String?,
    val comments: List<DanmuComment>,
    val candidateId: String? = null,
    val hasCandidates: Boolean = false,
) {
    companion object {
        fun parse(json: String): DanmuTrack {
            val result = Json.parseObject(json)
            val comments = Json.list(result["comments"]).mapNotNull { entry ->
                val tuple = Json.list(entry)
                if (tuple.size != 4) return@mapNotNull null
                val time = (tuple[0] as? Number)?.toDouble() ?: return@mapNotNull null
                if (!time.isFinite() || time < 0) return@mapNotNull null
                val mode = Json.positiveInt(tuple[1]) ?: return@mapNotNull null
                val color = (tuple[2] as? Number)?.toInt() ?: 0xffffff
                val text = Json.text(tuple[3]) ?: return@mapNotNull null
                DanmuComment((time * 1000).toLong(), mode, color, text)
            }.sortedBy { it.atMs }
            return DanmuTrack(
                Json.text(result["platformLabel"]), comments, Json.text(result["candidateId"]),
                Json.list(result["candidates"]).isNotEmpty(),
            )
        }
    }
}

/** Keep the previous window for comments still crossing the screen, plus one lookahead. */
internal class DanmuBuffer {
    private val windows = sortedMapOf<Long, DanmuTrack>()
    private val retryAt = mutableMapOf<Long, Long>()
    private var candidateId: String? = null

    fun at(positionMs: Long) = windows[start(positionMs)]
    fun comments() = windows.values.flatMap { it.comments }
    fun commentsBetween(startMs: Long, endMs: Long): List<DanmuComment> {
        val result = ArrayList<DanmuComment>()
        for (track in windows.values) {
            val comments = track.comments
            // parse() sorts each track. Start before all comments with the same timestamp.
            var index = comments.binarySearch { if (it.atMs < startMs) -1 else 1 }.inv()
            while (index < comments.size && comments[index].atMs < endMs) {
                result.add(comments[index++])
            }
        }
        return result
    }
    fun candidateFor(startMs: Long) = candidateId.takeUnless { startMs in retryAt }
    fun willRetry(positionMs: Long) = (retryAt[start(positionMs)] ?: Long.MAX_VALUE) != Long.MAX_VALUE

    fun next(positionMs: Long, durationMs: Long, nowMs: Long): Long? {
        val current = start(positionMs)
        val track = windows[current]
        if (track != null && !track.hasCandidates && track.comments.isEmpty()) return null
        val target = if (track == null) current else {
            val next = current + WINDOW_MS
            if (next - positionMs > PREFETCH_MS || (durationMs > 0 && next >= durationMs)) return null
            next
        }
        if (target in windows || nowMs < (retryAt[target] ?: 0L)) return null
        return target
    }

    fun store(startMs: Long, result: DanmuTrack?, nowMs: Long) {
        windows.keys.retainAll { it in (startMs - WINDOW_MS)..(startMs + WINDOW_MS) }
        retryAt.keys.retainAll { it in (startMs - WINDOW_MS)..(startMs + WINDOW_MS) }
        // Providers can return an empty list on a transient error. Retry once without pinning a source.
        if (result?.comments.isNullOrEmpty() && startMs !in retryAt) {
            retryAt[startMs] = nowMs + 6_000L
            return
        }
        if (result == null) {
            retryAt[startMs] = Long.MAX_VALUE
            return
        }
        retryAt.remove(startMs)
        windows[startMs] = result
        if (result.candidateId != null) candidateId = result.candidateId
    }

    companion object {
        const val WINDOW_MS = 120_000L
        private const val PREFETCH_MS = 45_000L
        fun start(positionMs: Long) = positionMs.coerceAtLeast(0L) / WINDOW_MS * WINDOW_MS
    }
}

/**
 * Converts sparse Media3 position samples into a smooth content-time clock.
 * Choreographer frame timestamps advance every display refresh, while the
 * player position is corrected only when a reliable sample is received.
 */
internal class DanmuClock {
    private var anchored = false
    private var anchorVideoMs = 0.0
    private var anchorFrameNanos = 0L
    private var playbackSpeed = 1f
    private var rateCorrection = 0.0

    fun sync(positionMs: Long, frameNanos: Long, speed: Float = 1f): Long {
        return syncExact(positionMs, frameNanos, speed).roundToLong()
    }

    fun syncExact(positionMs: Long, frameNanos: Long, speed: Float = 1f): Double {
        anchorVideoMs = positionMs.coerceAtLeast(0L).toDouble()
        anchorFrameNanos = frameNanos
        playbackSpeed = speed.takeIf { it.isFinite() && it > 0f } ?: 1f
        rateCorrection = 0.0
        anchored = true
        return anchorVideoMs
    }

    /**
     * Gently reconciles periodic player position samples without causing visual jitter
     * or tiny backward steps. Only large drifts (seek/stall) trigger a hard resync.
     */
    fun observeExact(
        positionMs: Long,
        frameNanos: Long,
        speed: Float = 1f,
        deadbandMs: Double = 60.0,
        forwardHardSyncMs: Double = 800.0,
        backwardHardSyncMs: Double = 2_500.0,
        catchUpMs: Double = 1_000.0,
        maxRateCorrection: Double = 0.06,
    ): Double {
        if (!anchored) return syncExact(positionMs, frameNanos, speed)
        val safeSpeed = speed.takeIf { it.isFinite() && it > 0f } ?: 1f
        val predicted = atExact(frameNanos, safeSpeed)
        val target = positionMs.coerceAtLeast(0L).toDouble()
        val drift = target - predicted
        if (drift > forwardHardSyncMs || drift < -backwardHardSyncMs) {
            return syncExact(positionMs, frameNanos, safeSpeed)
        }
        // Never pull content time backwards for a late player sample. A TV decoder can
        // report positions hundreds of milliseconds behind the vsync clock; snapping the
        // anchor there would freeze the danmu until the clock catches up again.
        val nextCorrection = if (drift > deadbandMs) {
            (drift / catchUpMs).coerceIn(0.0, maxRateCorrection)
        } else 0.0
        anchorVideoMs = predicted
        anchorFrameNanos = frameNanos
        playbackSpeed = safeSpeed
        rateCorrection = nextCorrection
        return predicted
    }

    fun at(frameNanos: Long, speed: Float = 1f): Long {
        return atExact(frameNanos, speed).roundToLong()
    }

    fun atExact(frameNanos: Long, speed: Float = 1f): Double {
        if (!anchored) return 0.0
        val safeSpeed = speed.takeIf { it.isFinite() && it > 0f } ?: 1f
        if (safeSpeed != playbackSpeed) {
            anchorVideoMs = valueAt(frameNanos)
            anchorFrameNanos = frameNanos
            playbackSpeed = safeSpeed
            rateCorrection = 0.0
        }
        return valueAt(frameNanos)
    }

    fun clear() {
        anchored = false
        anchorVideoMs = 0.0
        anchorFrameNanos = 0L
        playbackSpeed = 1f
        rateCorrection = 0.0
    }

    private fun valueAt(frameNanos: Long): Double {
        val elapsedNanos = (frameNanos - anchorFrameNanos).coerceAtLeast(0L)
        return anchorVideoMs + elapsedNanos / 1_000_000.0 * playbackSpeed * (1.0 + rateCorrection)
    }
}

/** Content time is the only clock. All scrolling comments move at the same speed. */
internal class DanmuTimeline(comments: List<DanmuComment>, lanes: Int) {
    class Placement(val comment: DanmuComment, val lane: Int, val width: Float, val endMs: Long) {
        fun left(now: Double, screenWidth: Int): Float = if (comment.mode == 1) {
            (screenWidth * (1.0 - (now - comment.atMs.toDouble()) / CROSSING_MS)).toFloat()
        } else (screenWidth - width) / 2f

        fun left(now: Long, screenWidth: Int): Float = left(now.toDouble(), screenWidth)
    }

    private var comments: List<DanmuComment> = comments
    private val nextScroll = LongArray(lanes)
    private val clear = LongArray(lanes)
    private val visible = ArrayList<Placement>()
    private var cursor = 0
    private var previous = -1.0

    /** Swap in prefetched/updated comments while preserving currently visible lanes. */
    fun updateComments(nextComments: List<DanmuComment>) {
        comments = nextComments
        if (previous < 0.0) {
            cursor = 0
            return
        }
        val cutoff = previous.toLong()
        cursor = comments.binarySearch { if (it.atMs <= cutoff) -1 else 1 }.inv()
    }

    fun update(
        now: Double,
        screenWidth: Int,
        blockedLane: (Int) -> Boolean = { false },
        measure: (String) -> Float,
    ): List<Placement> {
        if (previous < 0 || now < previous || now - previous > 1000.0) {
            visible.clear()
            nextScroll.fill(0)
            clear.fill(0)
            val start = (now - MAX_LIFETIME_MS).coerceAtLeast(0.0).toLong()
            cursor = comments.binarySearch { if (it.atMs < start) -1 else 1 }.inv()
        }
        previous = now
        for (i in visible.lastIndex downTo 0) if (visible[i].endMs.toDouble() <= now) visible.removeAt(i)
        while (cursor < comments.size && comments[cursor].atMs.toDouble() <= now) {
            val comment = comments[cursor++]
            val scroll = comment.mode == 1
            val available = if (scroll) nextScroll else clear
            val lane = if (comment.mode == 4) {
                available.indices.lastOrNull { !blockedLane(it) && available[it] <= comment.atMs } ?: -1
            } else {
                available.indices.firstOrNull { !blockedLane(it) && available[it] <= comment.atMs } ?: -1
            }
            if (lane < 0) continue
            val width = measure(comment.text)
            val end = if (scroll) {
                val tail = (CROSSING_MS * width / screenWidth).toLong()
                nextScroll[lane] = comment.atMs + tail + 350
                comment.atMs + tail + CROSSING_MS.toLong()
            } else {
                nextScroll[lane] = comment.atMs + 4000
                nextScroll[lane]
            }
            clear[lane] = end
            if (end.toDouble() > now) visible.add(Placement(comment, lane, width, end))
        }
        return visible
    }

    fun update(
        now: Long,
        screenWidth: Int,
        blockedLane: (Int) -> Boolean = { false },
        measure: (String) -> Float,
    ): List<Placement> = update(now.toDouble(), screenWidth, blockedLane, measure)

    private companion object {
        const val CROSSING_MS = 9000f
        const val MAX_LIFETIME_MS = 24000L
    }
}
