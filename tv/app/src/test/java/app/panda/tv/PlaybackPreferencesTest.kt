package app.panda.tv

import app.panda.tv.model.MediaItem
import app.panda.tv.model.MediaType
import app.panda.tv.model.Json
import app.panda.tv.net.PublicResponse
import app.panda.tv.playback.CatalogueFetcher
import app.panda.tv.playback.MediaFetcher
import app.panda.tv.playback.PlaybackService
import app.panda.tv.playback.repositorySourceRules
import app.panda.tv.playback.WarmMediaCache
import app.panda.tv.playback.mp4Opening
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.ByteArrayInputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

class PlaybackPreferencesTest {
    private val item = MediaItem("db-1", "Test work", MediaType.TV, emptyList(), year = 2023)
    private val rules = repositorySourceRules().let { original ->
        original.copy(sources = original.sources.filter { it.enabled }.take(3).mapIndexed { index, source ->
            val name = listOf("one", "two", "three")[index]
            source.copy(key = name, name = name, api = "https://$name.example.com/api", priority = 3 - index)
        })
    }
    private fun service(
        delays: Map<Pair<String, Int>, Long>,
        clock: () -> Long = System::currentTimeMillis,
        directory: (String) -> Unit = {},
        opened: (String, Int) -> Unit = { _, _ -> },
    ): PlaybackService {
        val metadata = CatalogueFetcher { raw, _ ->
            val name = URI(raw).host.substringBefore('.')
            directory(name)
            Json.stringify(mapOf("pagecount" to 1, "list" to listOf(mapOf(
                "vod_id" to "1", "vod_name" to item.title, "vod_year" to "2023", "type_name" to "电视剧",
                "vod_play_from" to "mp4", "vod_play_url" to (1..3).joinToString("#") { "第${it}集\$https://$name-media.example.com/$it.mp4" },
            ))))
        }
        val media = object : MediaFetcher {
            override suspend fun text(url: String, headers: Map<String, String>): Pair<String, String> = error("MP4 admission does not read a manifest")
            override suspend fun open(url: String, headers: Map<String, String>): PublicResponse {
                val uri = URI(url)
                val name = uri.host.substringBefore("-media")
                val episode = uri.path.substringAfterLast('/').substringBefore('.').toInt()
                opened(name, episode)
                delay(delays[name to episode] ?: 0L)
                val connection = object : HttpURLConnection(URL(url)) {
                    override fun connect() {}
                    override fun disconnect() {}
                    override fun usingProxy() = false
                }
                return PublicResponse(206, url, "video/mp4", mp4Opening.size.toLong(), null, "bytes", ByteArrayInputStream(mp4Opening), connection)
            }
        }
        return PlaybackService({ rules }, WarmMediaCache(), metadata, searchGraceMs = 10L, catalogueClock = clock,
            requeryDelayMs = 0L, firstSegmentGraceMs = 500L, betterPictureMs = 10L, turnMs = 1000L, mediaFetcher = media)
    }

    @Test
    fun `a directory timeout retains a recent choice for one refresh and rechecks the media`() = runBlocking {
        var now = 60_000L
        val opened = mutableListOf<String>()
        val playback = service(emptyMap(), clock = { now }, directory = { name ->
            if (now > 60_000L && name == "two") throw java.net.SocketTimeoutException()
        }) { name, _ -> opened.add(name) }
        assertEquals(3, playback.sources(item, 1, complete = true).list.size)
        now += 300_001L
        assertEquals("two", playback.resolve(item, 1, from = "two").sourceKey)
        assertEquals(listOf("two"), opened)
        assertEquals(3, playback.sources(item, 1, complete = true).list.size)
        now += 20_001L
        assertEquals(2, playback.sources(item, 1, complete = true).list.size)
        assertEquals(true, runCatching { playback.resolve(item, 2) }.isFailure)
    }

    @Test
    fun `a decoded line wins over an earlier preload until it fails or the viewer picks another`() = runBlocking {
        val playback = service(mapOf(("one" to 1) to 300L, ("three" to 1) to 300L,
            ("two" to 2) to 150L, ("three" to 2) to 300L))
        val first = playback.resolve(item, 1)
        assertEquals("two", first.sourceKey)
        assertEquals("one", playback.resolve(item, 2).sourceKey)
        playback.confirmPlayback(item.id, 1, requireNotNull(first.lineKey))
        val second = playback.resolve(item, 2)
        assertEquals("two", second.sourceKey)
        assertEquals(false, playback.sources(item, 2).manual)
        val refreshed = playback.resolve(item, 2, retry = true, switchingFrom = second)
        assertEquals(second.lineKey, refreshed.lineKey)
        val backup = playback.resolve(item, 2, retry = true, switchingFrom = refreshed,
            failedCandidates = setOf(requireNotNull(refreshed.candidateId)))
        assertEquals("one", backup.sourceKey)
        assertEquals("three", playback.resolve(item, 2, from = "three").sourceKey)
        playback.confirmPlayback(item.id, 2, requireNotNull(backup.lineKey))
        assertEquals("three", playback.resolve(item, 3).sourceKey)
    }

    @Test
    fun `manual choice replaces a previously completed next episode preload`() = runBlocking {
        val playback = service(mapOf(("two" to 2) to 300L, ("three" to 2) to 400L))
        assertEquals("one", URI(playback.resolve(item, 2).url).host.substringBefore("-media"))
        playback.resolve(item, 1, from = "two")
        assertEquals("two", URI(playback.resolve(item, 2).url).host.substringBefore("-media"))
        assertEquals("two", playback.sources(item, 2).current)
    }

    @Test
    fun `manual choice survives failures and retries until automatic selection is requested`() = runBlocking {
        val playback = service(mapOf(("two" to 2) to 150L, ("three" to 2) to 250L))
        playback.resolve(item, 1, from = "two")
        val next = playback.resolve(item, 2)
        assertEquals("two", next.sourceKey)
        assertEquals(true, playback.sources(item, 2).manual)
        val failed = runCatching {
            playback.resolve(item, 2, retry = true, failedCandidates = setOf(requireNotNull(next.candidateId)))
        }
        assertEquals(true, failed.isFailure)
        assertEquals("two", playback.resolve(item, 2, retry = true, userRetry = true).sourceKey)
        assertEquals("one", playback.resolve(item, 2, automatic = true).sourceKey)
        assertEquals(false, playback.sources(item, 2).manual)
    }

    @Test
    fun `late next episode preload cannot overwrite a committed manual choice`() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val playback = service(mapOf(("one" to 2) to 200L, ("two" to 2) to 600L, ("three" to 2) to 700L)) { name, ep ->
            if (name == "one" && ep == 2) started.complete(Unit)
        }
        val preparing = async { playback.resolve(item, 2) }
        started.await()
        playback.resolve(item, 1, from = "two")
        assertEquals("one", URI(preparing.await().url).host.substringBefore("-media"))
        assertEquals("two", URI(playback.resolve(item, 2).url).host.substringBefore("-media"))
        assertEquals("two", playback.sources(item, 2).current)
    }

    @Test
    fun `a superseded manual result cannot replace a newer successful source`() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val playback = service(mapOf(("two" to 1) to 200L)) { name, ep ->
            if (name == "two" && ep == 1) started.complete(Unit)
        }
        val older = async { playback.resolve(item, 1, from = "two") }
        started.await()
        val latest = playback.resolve(item, 1, from = "three")
        older.await()
        assertEquals("three", playback.sources(item, 1).current)
        assertEquals(latest, playback.resolve(item, 1))
        assertEquals("three", URI(playback.resolve(item, 2).url).host.substringBefore("-media"))
    }
}
