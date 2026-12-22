package app.panda.tv.playback

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DanmuTimelineTest {
    @Test fun `frame clock advances smoothly from the last player sample`() {
        val clock = DanmuClock()
        clock.sync(10_000L, 1_000_000_000L)
        assertEquals(10_000L, clock.at(1_000_000_000L))
        assertEquals(10_016L, clock.at(1_016_000_000L))
        assertEquals(10_033L, clock.at(1_033_000_000L))
        assertEquals(10_016.666, clock.atExact(1_016_666_667L), 0.001)

        clock.sync(11_050L, 2_000_000_000L)
        assertEquals(11_083L, clock.at(2_033_000_000L))
    }

    @Test fun `frame clock follows playback speed changes without jumping backwards`() {
        val clock = DanmuClock()
        clock.sync(5_000L, 0L, speed = 1f)
        assertEquals(5_500L, clock.at(500_000_000L, speed = 1f))
        val changed = clock.at(1_000_000_000L, speed = 2f)
        assertEquals(6_000L, changed)
        assertEquals(6_033L, clock.at(1_016_500_000L, speed = 2f))
    }

    @Test fun `sub-millisecond time keeps scrolling steps evenly spaced`() {
        val clock = DanmuClock().apply { sync(0L, 0L) }
        val timeline = DanmuTimeline(listOf(DanmuComment(0L, 1, 0xffffff, "平滑")), 1)
        fun leftAt(frameNanos: Long): Float {
            val now = clock.atExact(frameNanos)
            return timeline.update(now, 1400) { 200f }.single().left(now, 1400)
        }

        val first = leftAt(0L)
        val second = leftAt(16_666_667L)
        val third = leftAt(33_333_334L)
        assertEquals(first - second, second - third, 0.001f)
    }

    @Test fun `prefetches once with 45 seconds left and keeps scrolling comments across a window boundary`() {
        val buffer = DanmuBuffer()
        val first = DanmuTrack.parse("""{"candidateId":"source1","candidates":[{}],"comments":[[119,1,0,"过界"]]}""")
        val second = DanmuTrack.parse("""{"candidateId":"source1","candidates":[{}],"comments":[[120,1,0,"新段"]]}""")
        assertEquals(0L, buffer.next(35_000, 240_000, 0))
        buffer.store(0, first, 0)
        assertNull(buffer.next(74_999, 240_000, 0))
        assertEquals(120_000L, buffer.next(75_000, 240_000, 0))
        assertEquals("source1", buffer.candidateFor(120_000))
        buffer.store(120_000, second, 0)
        assertNull(buffer.next(100_000, 240_000, 0))
        assertEquals(second, buffer.at(120_000))
        val visible = DanmuTimeline(buffer.comments(), 2).update(120_500, 1400) { 200f }
        assertEquals(listOf("过界", "新段"), visible.map { it.comment.text })
        assertNull(buffer.next(224_000, 240_000, 0))
        assertEquals(7_200_000L, buffer.next(7_205_000, 0, 0))
        buffer.store(7_200_000, DanmuTrack(null, emptyList(), hasCandidates = true), 0)
        assertTrue(buffer.comments().isEmpty())
        assertEquals(0L, buffer.next(60_000, 0, 1))
    }

    @Test fun prewarmRangeKeepsEqualTimestampsAndExcludesTheNextRange() {
        val buffer = DanmuBuffer()
        buffer.store(0, DanmuTrack.parse("""{"comments":[[119,1,0,"甲"],[117,1,0,"之前"],[119,1,0,"乙"]]}"""), 0)
        buffer.store(120_000, DanmuTrack.parse("""{"comments":[[120,1,0,"丙"],[121,1,0,"之后"]]}"""), 0)
        assertEquals(listOf("甲", "乙", "丙"), buffer.commentsBetween(119_000, 121_000).map { it.text })
        assertEquals(listOf("之后"), buffer.commentsBetween(121_000, 122_000).map { it.text })
        assertTrue(buffer.commentsBetween(120_000, 120_000).isEmpty())
    }

    @Test fun `retries an empty window without pinning the previous source and isolates the next episode`() {
        val buffer = DanmuBuffer()
        val first = DanmuTrack.parse("""{"candidateId":"source1","comments":[[90,1,0,"第一集"]]}""")
        buffer.store(0, first, 0)
        buffer.store(120_000, DanmuTrack(null, emptyList()), 500)
        assertTrue(buffer.willRetry(120_000))
        assertNull(buffer.next(119_000, 0, 6_499))
        assertEquals(120_000L, buffer.next(120_050, 0, 6_500))
        assertNull(buffer.candidateFor(120_000))
        val recovered = DanmuTrack.parse("""{"candidateId":"source2","comments":[[122,1,0,"恢复"]]}""")
        buffer.store(120_000, recovered, 7_000)
        assertEquals("source2", buffer.candidateFor(240_000))
        assertEquals(first, buffer.at(60_000))
        assertFalse(buffer.willRetry(120_000))
        val nextEpisode = DanmuBuffer()
        assertNull(nextEpisode.candidateFor(0))
        assertTrue(nextEpisode.comments().isEmpty())
    }

    @Test fun `stops after one retry and lets a later time window load independently`() {
        val buffer = DanmuBuffer()
        buffer.store(0, null, 0)
        assertEquals(0L, buffer.next(1000, 0, 6_000))
        buffer.store(0, null, 6_000)
        assertFalse(buffer.willRetry(0))
        assertNull(buffer.next(60_000, 0, 60_000))
        assertEquals(120_000L, buffer.next(120_000, 0, 60_000))
        val empty = DanmuTrack(null, emptyList(), hasCandidates = true)
        buffer.store(120_000, empty, 61_000)
        buffer.store(120_000, empty, 67_000)
        assertEquals(empty, buffer.at(120_000))
        assertNull(buffer.next(120_000, 0, 68_000))
        assertEquals(240_000L, buffer.next(200_000, 0, 68_000))
    }

    @Test fun `reloads from content time on seek and does not advance on pause`() {
        val first = DanmuTrack.parse("""{"platformLabel":"腾讯视频","comments":[[48,5,0,"后段"],[0,1,16777215,"开场"],[-1,1,0,"无效"]]}""")
        assertEquals("腾讯视频", first.platform)
        assertEquals(2, first.comments.size)
        val timeline = DanmuTimeline(first.comments, 2)
        fun at(ms: Long) = timeline.update(ms, 1400) { 200f }.single()
        assertEquals(700f, at(4500).left(4500, 1400), 0.01f)
        assertEquals(700f, at(4500).left(4500, 1400), 0.01f)
        assertEquals("后段", at(49000).comment.text)
        assertEquals(600f, at(49000).left(49000, 1400), 0.01f)
        assertEquals("开场", at(1000).comment.text)
        val next = DanmuTimeline(listOf(DanmuComment(0, 4, 0, "第二集")), 2)
        assertEquals("第二集", next.update(0, 1400) { 200f }.single().comment.text)
    }

    @Test fun `keeps fixed and scrolling comments apart in a burst`() {
        val comments = listOf(0L, 5L, 10L, 1700L).map { DanmuComment(it, 1, 0, "滚动") } +
            DanmuComment(1900L, 5, 0, "置顶")
        val timeline = DanmuTimeline(comments, 2)
        val visible = timeline.update(2000, 1400) { 200f }
        assertEquals(listOf(0, 1, 0), visible.map { it.lane })
        assertTrue(visible.first().left(2000, 1400) + 200f < visible.last().left(2000, 1400))
        assertTrue(timeline.update(13000, 1400) { 200f }.isEmpty())
    }

    @Test fun `periodic clock observations absorb small jitter without stepping backwards`() {
        val clock = DanmuClock()
        clock.syncExact(10_000L, 1_000_000_000L)
        val predicted = clock.atExact(1_500_000_000L)
        assertEquals(10_500.0, predicted, 0.001)
        // Small backward player jitter must never pull the clock backwards.
        val observed = clock.observeExact(10_460L, 1_500_000_000L)
        assertEquals(10_500.0, observed, 0.001)
        // Medium drift starts a gradual catch-up instead of jumping in one frame.
        val nudged = clock.observeExact(10_600L, 1_500_000_000L)
        assertEquals(10_500.0, nudged, 0.001)
        val nextFrame = clock.atExact(1_516_666_667L)
        assertTrue(nextFrame > 10_516.0 && nextFrame < 10_518.0)
        // Large forward seek/stall drift performs a hard resync.
        assertEquals(20_000.0, clock.observeExact(20_000L, 1_500_000_000L), 0.001)
    }

    @Test fun `late tv player samples do not freeze a smoothly advancing clock`() {
        val clock = DanmuClock()
        clock.syncExact(10_000L, 0L)
        var previous = clock.atExact(0L)
        for (second in 1..6) {
            val frameNanos = second * 1_000_000_000L
            val predicted = clock.atExact(frameNanos)
            assertEquals(previous + 1_000.0, predicted, 0.001)
            // TV decoders may report a position well behind the rendered video clock.
            val observed = clock.observeExact((predicted - 260.0).toLong(), frameNanos)
            assertEquals(predicted, observed, 0.001)
            val next = clock.atExact(frameNanos + 16_666_667L)
            assertTrue(next > observed)
            previous = predicted
        }
    }

    @Test fun `updating prefetched comments preserves visible lanes and skips blocked notice lanes`() {
        val first = listOf(DanmuComment(1_000L, 1, 0xffffff, "第一条"))
        val timeline = DanmuTimeline(first, 3)
        val initial = timeline.update(1_200L, 1400, blockedLane = { it == 0 }) { 200f }
        assertEquals(listOf(1), initial.map { it.lane })

        val merged = first + DanmuComment(1_500L, 1, 0xffffff, "新窗口")
        timeline.updateComments(merged)
        val next = timeline.update(1_600L, 1400, blockedLane = { it == 0 }) { 200f }
        assertEquals(listOf("第一条", "新窗口"), next.map { it.comment.text })
        assertEquals(listOf(1, 2), next.map { it.lane })
    }
}
