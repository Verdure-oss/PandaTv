package app.panda.tv

import app.panda.tv.model.Copy
import app.panda.tv.model.Json
import app.panda.tv.model.MediaItem
import app.panda.tv.model.MediaType
import app.panda.tv.model.Rules
import app.panda.tv.playback.CatalogueFetcher
import app.panda.tv.playback.DefaultSourcesUnavailable
import app.panda.tv.playback.PlaybackService
import app.panda.tv.playback.repositorySourceRules
import app.panda.tv.playback.WarmMediaCache
import app.panda.tv.playback.WorkHints
import app.panda.tv.tvbox.BUNDLED_DRPY_JS_API
import app.panda.tv.tvbox.CloudDriveProvider
import app.panda.tv.tvbox.CustomRouteResolver
import app.panda.tv.tvbox.TvBoxConfig
import app.panda.tv.tvbox.TvBoxSite
import app.panda.tv.tvbox.TvBoxVod
import app.panda.tv.tvbox.TvBoxPlayResult
import kotlinx.coroutines.delay
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URI
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class PlaybackSearchTest {
    private val item = MediaItem("test-missing", "Test work", MediaType.TV, emptyList(), year = 2023)
    private val rules = repositorySourceRules().let { it.copy(sources = it.sources.filter { s -> s.enabled }.take(2)) }

    private fun found(id: String, episodes: String = "第1集\$https://cdn.example.com/1.m3u8") = Json.stringify(mapOf(
        "list" to listOf(mapOf(
            "vod_id" to id, "vod_name" to item.title, "vod_year" to "2023", "type_name" to "电视剧",
            "vod_play_from" to "hls", "vod_play_url" to episodes,
        )), "pagecount" to 1,
    ))

    private fun service(fetch: CatalogueFetcher) = PlaybackService(
        { rules }, WarmMediaCache(), fetch, searchGraceMs = 40L, requeryDelayMs = 10L,
    )

    @Test fun `a series retains its first available episode with an upstream total`() = runBlocking {
        val playback = service { _, _ -> found("first-episode") }
        val available = playback.availability(item, WorkHints(totalEpisodes = 50), complete = true)
        assertEquals(1, available.episodes)
        val merged = item.copy(episodes = available.episodes, totalEpisodes = 50)
        assertEquals("1/50集", Rules.episodeCountText(merged))
        assertEquals("连载中", Rules.seriesStatusText(merged))
    }

    @Test fun `a station exposes both flags and plays the selected flag for the correct episode`() = runBlocking {
        val site = TvBoxSite("station", "Station", 3, "csp_Station")
        val played = ArrayList<Pair<String, String>>()
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(TvBoxVod(
                "show", item.title, year = "2023", typeName = "电视剧", siteKey = site.key,
                playFrom = "first\$\$\$second", playUrl = "第1集\$opaque-1#第2集\$opaque-2\$\$\$第1集\$opaque-1#第2集\$opaque-2",
            ))
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String): TvBoxPlayResult {
                played.add(flag to id)
                return TvBoxPlayResult("https://media.example.org/$flag/$id.mp4", format = "mp4")
            }
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 10L, betterPictureMs = 10L, customRoutes = routes)
        val choices = playback.sources(item, 1).list
        assertEquals(listOf("Station / first", "Station / second"), choices.map { it.name })
        val second = choices[1]
        assertTrue(playback.resolve(item, 1, from = second.key).url.endsWith("/second/opaque-1.mp4"))
        assertEquals(second.key, playback.sources(item, 1).current)
        assertEquals(choices, playback.sources(item, 2).list)
        assertTrue(playback.resolve(item, 2).url.endsWith("/second/opaque-2.mp4"))
        assertEquals(second.key, playback.sources(item, 2).current)
        assertEquals(listOf("second" to "opaque-1", "second" to "opaque-2"), played)
    }

    @Test
    fun drpyRetriesTimeoutOnceAndReportsUnavailableDetailWithoutRetrying() = runBlocking {
        val site = TvBoxSite("script", "JS", 3, BUNDLED_DRPY_JS_API)
        var calls = 0
        var failure = "片源响应超时"
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                if (++calls == 1) error(failure)
                return listOf(TvBoxVod("show", item.title, year = "2023", typeName = "电视剧", siteKey = site.key,
                    playFrom = "主线", playUrl = "第1集\$opaque-1#第2集\$opaque-2"))
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        fun playback() = PlaybackService({ rules }, WarmMediaCache(), customRoutes = routes)
        assertEquals(2, playback().availability(item).episodes)
        assertEquals(2, calls)
        for ((message, expected) in listOf("站点请求失败（HTTP 403）" to Copy.Extra.DRPY_ACCESS_DENIED,
            "drpy 二级没有返回影片信息" to Copy.Extra.DRPY_MISSING_DETAIL)) {
            calls = 0
            failure = message
            assertEquals(expected, errorOf { playback().availability(item) }.message)
            assertEquals(1, calls)
        }
    }

    private suspend fun errorOf(block: suspend () -> Unit): Throwable = try {
        block()
        throw AssertionError("Expected a source verdict")
    } catch (error: IllegalStateException) {
        error
    }

    @Test
    fun `TVBox searches a playable station after the first sixteen entries`() = runBlocking {
        val sites = (1..24).map { number -> TvBoxSite("station-$number", "Station $number", 3, "csp_Station$number") }
        val asked = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = sites)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                asked.add(site.key)
                return if (site == sites.last()) listOf(TvBoxVod("1", item.title, year = "2023", typeName = "电视剧",
                    playFrom = "播放", playUrl = "1\$https://media.example.org/1.m3u8", siteKey = site.key)) else emptyList()
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 10L, customRoutes = routes)
        assertEquals(item.id, withTimeout(2_000L) { playback.prepareItem(item, 1) }.id)
        assertEquals("tvbox:station-24", playback.sources(item, 1).list.single().key)
        assertEquals(sites.map { it.key }.toSet(), asked)
    }

    @Test
    fun `verified TVBox series catalogue takes precedence over weak cloud file titles`() = runBlocking {
        val cloud = TvBoxSite("cloud", "Cloud", 3, "csp_Cloud")
        val verified = TvBoxSite("verified", "Verified", 3, "csp_Verified")
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(cloud, verified))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                if (site == verified) Thread.sleep(100L)
                return listOf(
                if (site == cloud) TvBoxVod("cloud", item.title, playFrom = "云盘", siteKey = site.key,
                    playUrl = (1..69).joinToString("#") { "云盘文件 $it\$https://media.example.org/cloud/$it.mp4" })
                else TvBoxVod("series", item.title, year = "2023", typeName = "电视剧", playFrom = "播放", siteKey = site.key,
                    playUrl = (1..30).joinToString("#") { "第${it}集\$https://media.example.org/series/$it.m3u8" }),
                )
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 10L, customRoutes = routes)
        val catalogue = withTimeout(2_000L) { playback.availability(item) }
        assertEquals(30, catalogue.episodes)
        assertEquals(null, catalogue.episodeTitles)
    }

    @Test
    fun `confirmed empty catalogues reject admission without fabricating episodes`() = runBlocking {
        val playback = service { _, _ -> "{\"list\":[],\"pagecount\":1}" }
        assertEquals(Copy.Extra.SOURCE_UNAVAILABLE, errorOf { playback.prepareItem(item, 1) }.message)
        assertEquals(null, playback.knownAvailability(item.id))
    }

    @Test
    fun `a catalogue with only episode one rejects episode two before player entry`() = runBlocking {
        val playback = service { _, _ -> found("1") }
        assertEquals(item.id, playback.prepareItem(item, 1).id)
        assertEquals(Copy.Extra.NO_EPISODE, errorOf { playback.prepareItem(item, 2) }.message)
    }

    @Test
    fun `partial imported catalogue retains the download failure and can retry the missing episode`() = runBlocking {
        val finishDownload = CompletableDeferred<Unit>()
        val rulesError = DefaultSourcesUnavailable()
        val loads = AtomicInteger()
        val now = AtomicLong(System.currentTimeMillis())
        val site = TvBoxSite(key = "cms", name = "CMS", type = 1, api = "https://cms.example.org/vod", vodOnly = true)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = true
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = site.api, sites = listOf(site), vodOnly = true)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(
                TvBoxVod(id = "1", name = item.title, year = "2023", typeName = "电视剧", playFrom = "hls",
                    playUrl = "第1集\$https://media.example.org/1.m3u8", siteKey = site.key),
            )
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("CMS uses direct media")
        }
        val playback = PlaybackService(
            loadDefaultRules = {
                if (loads.incrementAndGet() == 1) {
                    finishDownload.await()
                    throw rulesError
                }
                rules
            },
            warmCache = WarmMediaCache(),
            catalogueFetcher = CatalogueFetcher { _, _ -> found("2", "第1集\$https://cdn.example.com/1.m3u8#第2集\$https://cdn.example.com/2.m3u8") },
            searchGraceMs = 20L,
            catalogueClock = now::get,
            customRoutes = routes,
        )
        try {
            withTimeout(1500L) { assertEquals("tvbox:cms", playback.sources(item, 1).list.single().key) }
        } finally {
            finishDownload.complete(Unit)
        }
        assertTrue(runCatching { playback.prepareItem(item, 2, resume = true) }.exceptionOrNull() is DefaultSourcesUnavailable)
        assertTrue(runCatching { playback.sources(item, 2) }.exceptionOrNull() is DefaultSourcesUnavailable)
        assertTrue(runCatching { playback.resolve(item, 2) }.exceptionOrNull() is DefaultSourcesUnavailable)
        assertEquals(item.id, playback.prepareItem(item, 1).id)
        assertEquals(1, loads.get())

        now.addAndGet(5_001L)
        val prepared = playback.prepareItem(item, 2, resume = true)
        assertEquals(2, Rules.episodeToPlay(prepared, 2))
        assertTrue(playback.sources(item, 2).list.isNotEmpty())
        assertEquals(2, loads.get())
    }

    @Test
    fun `sparse lines expose only real episodes and resume past a missing history entry`() = runBlocking {
        val first = URI(rules.sources.first().api).host
        val playback = service { url, _ ->
            val number = if (URI(url).host == first) 3 else 103
            found("1", "第${number}集\$https://cdn.example.com/$number.m3u8")
        }
        val prepared = playback.prepareItem(item, 1, resume = true)
        assertEquals(listOf(3, 103), prepared.episodeNumbers)
        assertEquals(3, Rules.episodeToPlay(prepared, 1))
        assertEquals(103, Rules.nextEpisode(prepared, 3))
        assertEquals(Copy.Extra.NO_EPISODE, errorOf { playback.prepareItem(item, 4) }.message)
    }

    @Test
    fun `resume waits for the preferred episode in a late source before falling forward`() = runBlocking {
        val slow = URI(rules.sources.last().api).host
        val release = CompletableDeferred<Unit>()
        val playback = service { url, _ ->
            if (URI(url).host == slow) {
                release.await()
                found("2", "第2集\$https://cdn.example.com/2.m3u8")
            } else found("1", "第1集\$https://cdn.example.com/1.m3u8#第3集\$https://cdn.example.com/3.m3u8")
        }
        assertEquals(listOf(1, 3), playback.availability(item).episodeNumbers)
        val pending = async(start = CoroutineStart.UNDISPATCHED) { playback.prepareItem(item, 2, resume = true) }
        release.complete(Unit)
        val prepared = withTimeout(2000L) { pending.await() }
        assertEquals(listOf(1, 2, 3), Rules.playableEpisodes(prepared))
        assertEquals(2, Rules.episodeToPlay(prepared, 2))
    }

    @Test
    fun `recent failed catalogue is retryable and never cached as absence`() = runBlocking {
        val failingHost = URI(rules.sources.last().api).host
        val calls = AtomicInteger()
        val playback = service { url, _ ->
            calls.incrementAndGet()
            if (URI(url).host == failingHost) throw IllegalStateException("connection timed out")
            "{\"list\":[],\"pagecount\":1}"
        }
        assertEquals(Copy.Extra.UNAVAILABLE, errorOf { playback.prepareItem(item, 1) }.message)
        val firstCalls = calls.get()
        assertEquals(Copy.Extra.UNAVAILABLE, errorOf { playback.prepareItem(item, 1) }.message)
        assertTrue("Failure must cause another lookup", calls.get() > firstCalls)
    }

    @Test
    fun `first playable answer returns without waiting for slow catalogue`() = runBlocking {
        val slowHost = URI(rules.sources.last().api).host
        val playback = service { url, _ ->
            if (URI(url).host == slowHost) {
                delay(650L)
                found("slow")
            } else {
                delay(15L)
                found("fast")
            }
        }
        val started = System.nanoTime()
        playback.prepareItem(item, 1)
        val elapsedMs = (System.nanoTime() - started) / 1_000_000L
        assertTrue("Playable answer waited ${elapsedMs}ms for a slow catalogue", elapsedMs < 400L)
    }

    @Test
    fun `a verified numbered catalogue does not spend the full grace period waiting for a slow site`() = runBlocking {
        val slowHost = URI(rules.sources.last().api).host
        val slow = CompletableDeferred<Unit>()
        val playback = PlaybackService({ rules }, WarmMediaCache(), CatalogueFetcher { url, _ ->
            if (URI(url).host == slowHost) slow.await()
            found("matched", "第1集\$https://cdn.example.com/1.m3u8#第2集\$https://cdn.example.com/2.m3u8")
        })
        try {
            assertEquals(2, withTimeout(900L) { playback.availability(item) }.episodes)
        } finally {
            slow.complete(Unit)
        }
    }

    @Test
    fun `late catalogue source is kept after the early answer is cached`() = runBlocking {
        val slowHost = URI(rules.sources.last().api).host
        val playback = service { url, _ ->
            if (URI(url).host == slowHost) delay(650L) else delay(15L)
            found(if (URI(url).host == slowHost) "slow" else "fast")
        }
        playback.prepareItem(item, 1)
        delay(750L)
        assertEquals("Late source must be present in the cache", 2, playback.sources(item, 1).list.size)
    }

    @Test
    fun `last bundled fallback starts while first eight catalogues are waiting`() = runBlocking {
        val allRules = repositorySourceRules().let { it.copy(sources = it.sources.filter { source -> source.enabled }) }
        assertEquals(9, allRules.sources.size)
        val waiting = List(8) { CompletableDeferred<Unit>() }
        val release = CompletableDeferred<Unit>()
        val fallbackStarted = CompletableDeferred<Unit>()
        val lastHost = URI(allRules.sources.last().api).host
        val answer = found("last-fallback")
        val playback = PlaybackService({ allRules }, WarmMediaCache(), CatalogueFetcher { url, _ ->
            if (URI(url).host == lastHost) {
                fallbackStarted.complete(Unit)
                answer
            } else {
                val index = allRules.sources.indexOfFirst { URI(it.api).host == URI(url).host }
                waiting[index].complete(Unit)
                release.await()
                "{\"list\":[],\"pagecount\":1}"
            }
        }, searchGraceMs = 30L, requeryDelayMs = 10L)

        val lookup = async(start = CoroutineStart.UNDISPATCHED) { playback.prepareItem(item, 1) }
        for (started in waiting) withTimeout(1_000L) { started.await() }
        withTimeout(500L) { fallbackStarted.await() }
        release.complete(Unit)
        assertEquals(item.id, withTimeout(1_000L) { lookup.await() }.id)
    }

    @Test
    fun `cancelling one screen does not cancel a shared playback admission`() = runBlocking {
        val asked = CompletableDeferred<Unit>()
        val answer = CompletableDeferred<Unit>()
        val calls = AtomicInteger()
        val playback = service { _, _ ->
            calls.incrementAndGet()
            asked.complete(Unit)
            answer.await()
            found("1")
        }
        val first = async { playback.prepareItem(item, 1) }
        asked.await()
        val second = async { playback.prepareItem(item, 1) }
        delay(15L)
        first.cancelAndJoin()
        answer.complete(Unit)
        assertEquals(item.id, withTimeout(800L) { second.await() }.id)
        assertEquals("Screens share one request per enabled source", 2, calls.get())
    }

    @Test
    fun `cancelling a preload does not cancel an active resolver awaiting it`() = runBlocking {
        val asked = CompletableDeferred<Unit>()
        val answer = CompletableDeferred<Unit>()
        val playback = service { _, _ ->
            asked.complete(Unit)
            answer.await()
            "{\"list\":[],\"pagecount\":1}"
        }
        val preload = async { playback.resolve(item, 1) }
        asked.await()
        val active = async { runCatching { playback.resolve(item, 1) }.exceptionOrNull() }
        delay(20L)
        preload.cancelAndJoin()
        answer.complete(Unit)
        val result = withTimeout(1_000L) { active.await() }
        assertEquals("An active request must recover the cancelled shared resolution", Copy.Extra.NO_EPISODE, result?.message)
    }

    @Test
    fun `weak custom route candidates stay ahead of verified default route when custom route is primary`() = runBlocking {
        val site = TvBoxSite("route-a:station", "Custom Station", 3, "csp_Custom")
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = true
            override fun enabledRouteOrder() = listOf("route-a", null)
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(
                TvBoxVod("1", item.title, playFrom = "线路", playUrl = "第1集\$https://custom.example.org/1.m3u8", siteKey = site.key),
            )
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(),
            CatalogueFetcher { _, _ -> found("builtin") },
            searchGraceMs = 20L, weakSearchGraceMs = 40L, customRoutes = routes,
        )
        val listed = withTimeout(2_000L) { playback.sources(item, 1, complete = true).list }
        assertEquals("tvbox:route-a:station", listed.first().key)
        assertTrue("Built-in fallback must remain available", listed.any { !it.key.startsWith("tvbox:") })
    }

    @Test
    fun `weak TVBox result publishes after weak grace without waiting for slow sites`() = runBlocking {
        val fast = TvBoxSite("fast", "Fast", 3, "csp_Fast")
        val hung = TvBoxSite("hung", "Hung", 3, "csp_Hung")
        val releaseHung = java.util.concurrent.CountDownLatch(1)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(fast, hung))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                if (site == hung) {
                    releaseHung.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    return emptyList()
                }
                return listOf(TvBoxVod("1", item.title, playFrom = "播放", playUrl = "第1集\$https://media.example.org/1.m3u8", siteKey = site.key))
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(),
            searchGraceMs = 15L, weakSearchGraceMs = 40L, catalogueTimeoutMs = 250, customRoutes = routes,
        )
        val started = System.nanoTime()
        try {
            assertEquals(item.id, withTimeout(1_000L) { playback.prepareItem(item, 1) }.id)
            val elapsedMs = (System.nanoTime() - started) / 1_000_000L
            assertTrue("Weak custom match waited ${elapsedMs}ms for hung site", elapsedMs < 450L)
            assertEquals("tvbox:fast", playback.sources(item, 1).list.first().key)
        } finally {
            releaseHung.countDown()
        }
    }

    @Test
    fun `TVBox detail omitting title and year preserves search metadata`() = runBlocking {
        val site = TvBoxSite("detail-loss", "Detail Loss", 3, "csp_DetailLoss")
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(
                TvBoxVod("42", item.title, year = "2023年", typeName = "电视剧", siteKey = site.key),
            )
            override fun detail(site: TvBoxSite, vodId: String) = TvBoxVod(
                id = vodId, name = vodId, playFrom = "主线",
                playUrl = "第1集\$https://media.example.org/42-1.m3u8", siteKey = site.key,
            )
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 15L, weakSearchGraceMs = 40L, customRoutes = routes)
        assertEquals(item.id, withTimeout(1_500L) { playback.prepareItem(item, 1) }.id)
        assertEquals("tvbox:detail-loss", playback.sources(item, 1).list.single().key)
    }

    @Test
    fun `unapproved TVBox plugins surface plugin approval error instead of generic unavailable`() = runBlocking {
        val sites = listOf(
            TvBoxSite("jar-a", "Jar A", 3, "csp_JarA"),
            TvBoxSite("jar-b", "Jar B", 3, "csp_JarB"),
        )
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = sites)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> =
                throw IllegalStateException(Copy.Extra.PLUGIN_APPROVAL_REQUIRED)
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 15L, customRoutes = routes)
        assertEquals(Copy.Extra.PLUGIN_APPROVAL_REQUIRED, errorOf { playback.prepareItem(item, 1) }.message)
    }

    @Test
    fun `unapproved TVBox plugins surface approval error when default route is primary and empty`() = runBlocking {
        val site = TvBoxSite("route-a:jar", "Jar", 3, "csp_Jar")
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = true
            override fun enabledRouteOrder() = listOf(null, "route-a")
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> =
                throw IllegalStateException(Copy.Extra.PLUGIN_APPROVAL_REQUIRED)
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(), CatalogueFetcher { _, _ -> "{\"list\":[],\"pagecount\":1}" },
            searchGraceMs = 15L, customRoutes = routes,
        )
        assertEquals(Copy.Extra.PLUGIN_APPROVAL_REQUIRED, errorOf { playback.prepareItem(item, 1) }.message)
        assertEquals(Copy.Extra.PLUGIN_APPROVAL_REQUIRED, Copy.errorText(IllegalStateException(Copy.Extra.PLUGIN_APPROVAL_REQUIRED)))
    }

    @Test
    fun `built-in primary route publishes early without waiting for slow custom route`() = runBlocking {
        val slowSite = TvBoxSite("route-slow:station", "Slow Station", 3, "csp_Slow")
        val releaseCustom = java.util.concurrent.CountDownLatch(1)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = true
            override fun enabledRouteOrder() = listOf(null, "route-slow")
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(slowSite))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                releaseCustom.await(3, java.util.concurrent.TimeUnit.SECONDS)
                return emptyList()
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(),
            CatalogueFetcher { _, _ -> found("builtin-fast") },
            searchGraceMs = 20L, weakSearchGraceMs = 40L, customRoutes = routes,
        )
        val started = System.nanoTime()
        try {
            assertEquals(item.id, withTimeout(1_000L) { playback.prepareItem(item, 1) }.id)
            val elapsedMs = (System.nanoTime() - started) / 1_000_000L
            assertTrue("Built-in primary route waited ${elapsedMs}ms for slow custom route", elapsedMs < 400L)
        } finally {
            releaseCustom.countDown()
        }
    }

    @Test
    fun `TVBox detail with conflicting year is rejected instead of falling back to search record`() = runBlocking {
        val site = TvBoxSite("year-conflict", "Year Conflict", 3, "csp_YearConflict")
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(
                TvBoxVod("42", item.title, year = "2023", typeName = "电视剧", siteKey = site.key),
            )
            override fun detail(site: TvBoxSite, vodId: String) = TvBoxVod(
                id = vodId, name = item.title, year = "1990", typeName = "电视剧",
                playFrom = "主线", playUrl = "第1集\$https://wrong.example.org/1990.m3u8", siteKey = site.key,
            )
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 15L, weakSearchGraceMs = 40L, customRoutes = routes)
        assertEquals(Copy.Extra.SOURCE_UNAVAILABLE, errorOf { playback.prepareItem(item, 1) }.message)
    }

    @Test
    fun `timed out blocking TVBox calls keep semaphore permits until completion`() = runBlocking {
        val sites = (1..24).map { number -> TvBoxSite("blocked-$number", "Blocked $number", 3, "csp_Blocked$number") }
        val active = AtomicInteger()
        val peak = AtomicInteger()
        val release = java.util.concurrent.CountDownLatch(1)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = sites)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                val nowActive = active.incrementAndGet()
                peak.accumulateAndGet(nowActive, Math::max)
                try {
                    val deadline = System.nanoTime() + java.util.concurrent.TimeUnit.MILLISECONDS.toNanos(180L)
                    while (release.count > 0 && System.nanoTime() < deadline) {
                        try {
                            release.await(20, java.util.concurrent.TimeUnit.MILLISECONDS)
                        } catch (_: InterruptedException) {
                            // Simulate a synchronous spider call that ignores thread interruption.
                        }
                    }
                    return emptyList()
                } finally {
                    active.decrementAndGet()
                }
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(),
            searchGraceMs = 15L, weakSearchGraceMs = 30L, catalogueTimeoutMs = 40, customRoutes = routes,
        )
        try {
            assertEquals(Copy.Extra.UNAVAILABLE, errorOf { playback.prepareItem(item, 1) }.message)
            assertTrue("Peak custom concurrency ${peak.get()} exceeded 12", peak.get() <= 12)
        } finally {
            release.countDown()
        }
    }

    @Test
    fun `fast TVBox site keeps its permit through detail while twelve slow sites saturate searches`() = runBlocking {
        val fast = TvBoxSite("fast-detail", "Fast Detail", 3, "csp_FastDetail")
        val slow = (1..12).map { number -> TvBoxSite("slow-$number", "Slow $number", 3, "csp_Slow$number") }
        val sites = listOf(fast) + slow
        val releaseSlow = java.util.concurrent.CountDownLatch(1)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = sites)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                if (site == fast) return listOf(TvBoxVod("42", item.title, year = "2023", typeName = "电视剧", siteKey = site.key))
                val deadline = System.nanoTime() + java.util.concurrent.TimeUnit.MILLISECONDS.toNanos(300L)
                while (releaseSlow.count > 0 && System.nanoTime() < deadline) {
                    try {
                        releaseSlow.await(20, java.util.concurrent.TimeUnit.MILLISECONDS)
                    } catch (_: InterruptedException) {
                    }
                }
                return emptyList()
            }
            override fun detail(site: TvBoxSite, vodId: String) = if (site == fast) TvBoxVod(
                id = vodId, name = item.title, year = "2023", typeName = "电视剧",
                playFrom = "主线", playUrl = "第1集\$https://media.example.org/42.m3u8", siteKey = site.key,
            ) else null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(),
            searchGraceMs = 15L, weakSearchGraceMs = 30L, catalogueTimeoutMs = 100, customRoutes = routes,
        )
        try {
            assertEquals(item.id, withTimeout(1_000L) { playback.prepareItem(item, 1) }.id)
            assertEquals("tvbox:fast-detail", playback.sources(item, 1).list.single().key)
        } finally {
            releaseSlow.countDown()
        }
    }

    @Test
    fun `route-ordered ranking still aligns episode runs globally across custom and default routes`() = runBlocking {
        val hints = WorkHints(aliases = listOf("合辑 第11-20集"))
        val site = TvBoxSite("route-a:ranged", "Ranged Station", 3, "csp_Ranged")
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = true
            override fun enabledRouteOrder() = listOf("route-a", null)
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(
                TvBoxVod(
                    id = "c1", name = "合辑", year = "2023", typeName = "电视剧",
                    playFrom = "线路",
                    playUrl = (1..20).joinToString("#") { "第${it}集\$https://custom.example.org/$it.m3u8" },
                    siteKey = site.key,
                ),
            )
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val builtInTwelve = (1..12).joinToString("#") { "第${it}集\$https://cdn.example.com/$it.m3u8" }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(),
            CatalogueFetcher { _, _ -> found("builtin-12", builtInTwelve) },
            searchGraceMs = 20L, weakSearchGraceMs = 40L, customRoutes = routes,
        )
        val availability = withTimeout(2_000L) { playback.availability(item, hints = hints, complete = true) }
        assertEquals(10, availability.episodes)
        assertEquals(Copy.Extra.NO_EPISODE, errorOf { playback.prepareItem(item, 11, hints = hints) }.message)
    }

    @Test
    fun `complete TVBox search still queries aliases for queued sites after early publish`() = runBlocking {
        val alias = "测试剧别名"
        val hints = WorkHints(aliases = listOf(alias))
        val fastWeak = TvBoxSite("fast-weak", "Fast Weak", 3, "csp_FastWeak")
        val slow = (1..12).map { number -> TvBoxSite("slow-$number", "Slow $number", 3, "csp_Slow$number") }
        val fallback = TvBoxSite("fallback", "Fallback Alias", 3, "csp_Fallback")
        val sites = listOf(fastWeak) + slow + listOf(fallback)
        val headPublished = java.util.concurrent.CountDownLatch(1)
        val fallbackTerms = java.util.concurrent.CopyOnWriteArrayList<String>()
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = "https://config.example.org/tv", sites = sites)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> = when (site) {
                fastWeak -> if (keyword == item.title) listOf(
                    TvBoxVod(
                        id = "weak-1", name = item.title, year = "", typeName = "",
                        playFrom = "弱线", playUrl = "第1集\$https://weak.example.org/1.m3u8", siteKey = site.key,
                    ),
                ) else emptyList()
                fallback -> {
                    fallbackTerms.add(keyword)
                    if (keyword == alias) listOf(
                        TvBoxVod(
                            id = "fb-1", name = alias, year = "2023", typeName = "电视剧",
                            playFrom = "备线", playUrl = "第1集\$https://fallback.example.org/1.m3u8", siteKey = site.key,
                        ),
                    ) else emptyList()
                }
                else -> {
                    headPublished.await(2, java.util.concurrent.TimeUnit.SECONDS)
                    emptyList()
                }
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(),
            searchGraceMs = 15L, weakSearchGraceMs = 25L, catalogueTimeoutMs = 3_000, customRoutes = routes,
        )
        try {
            assertEquals(item.id, withTimeout(1_000L) { playback.prepareItem(item, 1, hints = hints) }.id)
            headPublished.countDown()
            val full = withTimeout(2_000L) { playback.sources(item, 1, hints = hints, complete = true) }
            val keys = full.list.map { it.key }
            assertTrue("Expected fallback alias site in complete sources, got $keys (queried=$fallbackTerms)", "tvbox:fallback" in keys)
            assertTrue("Expected alias query on fallback site, got $fallbackTerms", alias in fallbackTerms)
            val cached = withTimeout(1_000L) { playback.sources(item, 1, hints = hints, complete = true) }
            assertTrue("Expected cached complete sources to retain tvbox:fallback", "tvbox:fallback" in cached.list.map { it.key })
        } finally {
            headPublished.countDown()
        }
    }

    @Test
    fun `early custom route snapshot preserves run alignment from already completed fallback route`() = runBlocking {
        val hints = WorkHints(aliases = listOf("合辑 第11-20集"))
        val primary = TvBoxSite("route-a:plain", "Plain", 3, "csp_Plain")
        val ranged = TvBoxSite("route-b:ranged", "Ranged", 3, "csp_Ranged")
        val slow = TvBoxSite("route-b:slow", "Slow", 3, "csp_Slow")
        val rangedReturned = java.util.concurrent.CountDownLatch(1)
        val releaseSlow = java.util.concurrent.CountDownLatch(1)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override fun enabledRouteOrder() = listOf("route-a", "route-b")
            override suspend fun loadActiveConfig() = TvBoxConfig(
                sourceUrl = "https://config.example.org/tv", sites = listOf(primary, ranged, slow),
            )
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                if (site == slow) {
                    releaseSlow.await(2, java.util.concurrent.TimeUnit.SECONDS)
                    return emptyList()
                }
                if (site == primary) {
                    rangedReturned.await(1, java.util.concurrent.TimeUnit.SECONDS)
                    Thread.sleep(60L)
                } else {
                    rangedReturned.countDown()
                }
                return listOf(
                    TvBoxVod(
                        id = site.key,
                        name = if (site == ranged) "合辑" else item.title,
                        year = "2023",
                        typeName = "电视剧",
                        playFrom = "播放",
                        playUrl = (1..20).joinToString("#") { "第${it}集\$https://media.example.org/${site.key}/$it.m3u8" },
                        siteKey = site.key,
                    ),
                )
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(), customRoutes = routes,
            searchGraceMs = 20L, weakSearchGraceMs = 30L, catalogueTimeoutMs = 2_000,
        )
        try {
            val early = withTimeout(1_000L) { playback.availability(item, hints) }
            assertEquals(10, early.episodes)
            assertEquals("tvbox:route-a:plain", withTimeout(1_000L) { playback.sources(item, 1, hints).list.single().key })
            releaseSlow.countDown()
            val complete = withTimeout(1_000L) { playback.availability(item, hints, complete = true) }
            assertEquals(10, complete.episodes)
            assertEquals(Copy.Extra.NO_EPISODE, errorOf { playback.prepareItem(item, 11, hints) }.message)
        } finally {
            releaseSlow.countDown()
        }
    }

    @Test
    fun `early mixed built-in snapshot preserves run alignment from completed fallback custom route`() = runBlocking {
        val hints = WorkHints(aliases = listOf("合辑 第11-20集"))
        val primaryCustom = TvBoxSite("route-a:plain", "Plain", 3, "csp_Plain")
        val ranged = TvBoxSite("route-b:ranged", "Ranged", 3, "csp_Ranged")
        val slow = TvBoxSite("route-b:slow", "Slow", 3, "csp_Slow")
        val customReady = java.util.concurrent.CountDownLatch(2)
        val releaseSlow = java.util.concurrent.CountDownLatch(1)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = true
            override fun enabledRouteOrder() = listOf(null, "route-a", "route-b")
            override suspend fun loadActiveConfig() = TvBoxConfig(
                sourceUrl = "https://config.example.org/tv", sites = listOf(primaryCustom, ranged, slow),
            )
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                if (site == slow) {
                    releaseSlow.await(2, java.util.concurrent.TimeUnit.SECONDS)
                    return emptyList()
                }
                val result = listOf(
                    TvBoxVod(
                        id = site.key,
                        name = if (site == ranged) "合辑" else item.title,
                        year = "2023",
                        typeName = "电视剧",
                        playFrom = "播放",
                        playUrl = (1..20).joinToString("#") { "第${it}集\$https://media.example.org/${site.key}/$it.m3u8" },
                        siteKey = site.key,
                    ),
                )
                customReady.countDown()
                return result
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val builtInTwenty = (1..20).joinToString("#") { "第${it}集\$https://cdn.example.com/$it.m3u8" }
        val playback = PlaybackService(
            { rules }, WarmMediaCache(),
            CatalogueFetcher { _, _ ->
                customReady.await(1, java.util.concurrent.TimeUnit.SECONDS)
                delay(60L)
                found("builtin-20", builtInTwenty)
            },
            searchGraceMs = 15L, weakSearchGraceMs = 25L, catalogueTimeoutMs = 2_000, customRoutes = routes,
        )
        try {
            val early = withTimeout(1_000L) { playback.availability(item, hints) }
            assertEquals(10, early.episodes)
            releaseSlow.countDown()
            val complete = withTimeout(1_000L) { playback.availability(item, hints, complete = true) }
            assertEquals(10, complete.episodes)
            assertEquals(Copy.Extra.NO_EPISODE, errorOf { playback.prepareItem(item, 11, hints) }.message)
        } finally {
            releaseSlow.countDown()
        }
    }

    @Test
    fun `TVBox site selection ignores route UUID and URL digits while preserving direct playback`() = runBlocking {
        val direct = TvBoxSite(
            "11111111-1115-4111-8115-111111111115:normal",
            "普通秒播",
            3,
            "https://api.example.org/115/189/123",
            crawlerKey = "normal",
        )
        val cloud = TvBoxSite(
            "11111111-4115-4116-8115-111111111116:mouou",
            "木偶4K",
            3,
            "csp_AiNewMuOu",
            crawlerKey = "csp_AiNewMuOu",
        )
        val baidu = TvBoxSite(
            "11111111-4115-4117-8115-111111111117:baidu",
            "百度网盘",
            3,
            "csp_Baidu",
            crawlerKey = "csp_Baidu",
        )
        var loggedIn = emptySet<CloudDriveProvider>()
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override fun configuredCloudProviders() = loggedIn
            override suspend fun loadActiveConfig() = TvBoxConfig("https://config.example.org/tv", sites = listOf(direct, cloud, baidu))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(TvBoxVod(
                id = site.key,
                name = item.title,
                year = "2023",
                typeName = "电视剧",
                siteKey = site.key,
                playFrom = if (site == direct) "普通" else "夸克原画\$\$\$普通",
                playUrl = if (site == direct) "第1集\$https://media.example.org/115.mp4"
                else "第1集\$quark_ep1\$\$\$第1集\$https://pan.baidu.com/s/share",
            ))
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = TvBoxPlayResult("https://media.example.org/play.mp4")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 15L, customRoutes = routes)
        assertEquals(listOf("tvbox:${direct.key}"), playback.sources(item, 1, complete = true).list.map { it.key })

        loggedIn = setOf(CloudDriveProvider.QUARK)
        playback.invalidateCaches()
        assertEquals(
            setOf("tvbox:${direct.key}", "tvbox:${cloud.key}"),
            playback.sources(item, 1, complete = true).list.map { it.key }.toSet(),
        )
    }

    @Test
    fun `credential changes clear cached catalogue and discard stale inflight results`() = runBlocking {
        val site = TvBoxSite("route:station", "Station", 3, "csp_Station", crawlerKey = "csp_Station")
        val generation = AtomicInteger(0)
        val oldStarted = java.util.concurrent.CountDownLatch(1)
        val releaseOld = java.util.concurrent.CountDownLatch(1)
        val newStarted = java.util.concurrent.CountDownLatch(1)
        val releaseNew = java.util.concurrent.CountDownLatch(1)
        val routes = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override fun usesBuiltInRoutes() = false
            override suspend fun loadActiveConfig() = TvBoxConfig("https://config.example.org/tv", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> {
                val episodes = if (generation.get() == 0) {
                    oldStarted.countDown()
                    releaseOld.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    (1..2).joinToString("#") { "第${it}集\$https://media.example.org/old/$it.m3u8" }
                } else {
                    newStarted.countDown()
                    releaseNew.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    (1..3).joinToString("#") { "第${it}集\$https://media.example.org/new/$it.m3u8" }
                }
                return listOf(TvBoxVod(
                    id = "1",
                    name = item.title,
                    year = "2023",
                    typeName = "电视剧",
                    playFrom = "播放",
                    playUrl = episodes,
                    siteKey = site.key,
                ))
            }
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String) = error("Only catalogue lookup is needed")
        }
        val playback = PlaybackService({ rules }, WarmMediaCache(), searchGraceMs = 10L, customRoutes = routes)
        val stale = async(Dispatchers.Default) { playback.availability(item, complete = true) }
        assertTrue(oldStarted.await(2, java.util.concurrent.TimeUnit.SECONDS))
        generation.set(1)
        playback.invalidateCaches()
        val fresh = async(Dispatchers.Default) { playback.availability(item, complete = true) }
        assertTrue(newStarted.await(2, java.util.concurrent.TimeUnit.SECONDS))
        releaseOld.countDown()
        releaseNew.countDown()
        assertEquals(3, withTimeout(2_000L) { fresh.await() }.episodes)
        assertEquals(3, withTimeout(2_000L) { stale.await() }.episodes)
        assertEquals(3, playback.knownAvailability(item.id)?.episodes)
        playback.invalidateCaches()
        assertEquals(null, playback.knownAvailability(item.id))
    }
}
