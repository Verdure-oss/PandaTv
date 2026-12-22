package app.panda.tv.tvbox

import app.panda.tv.model.Copy
import app.panda.tv.model.Json
import app.panda.tv.playback.CatalogueFetcher
import app.panda.tv.playback.MediaFetcher
import app.panda.tv.playback.PlaybackService
import app.panda.tv.playback.WarmMediaCache
import app.panda.tv.playback.admissionCatalogue
import app.panda.tv.playback.admissionMovie
import app.panda.tv.playback.admissionResponse
import app.panda.tv.playback.admissionRules
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.URI
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class TvBoxPhoneManagerTest {
    @Test fun `paired spider requests require the pairing key and stream only opaque media capabilities`() {
        val calls = ArrayList<Pair<String, Map<String, Any?>>>()
        val capability = "12345678-1234-1234-1234-123456789abc"
        val server = TvBoxLanServer(
            tvBoxStore = TvBoxStore(File(tempFolder.root, "gateway-routes.json")),
            cloudStore = CloudDriveStore(File(tempFolder.root, "gateway-clouds.json")),
            onPushRoute = { _, _, _ -> error("Unexpected route import") },
            onSpiderRequest = { operation, payload -> calls.add(operation to payload); mapOf("text" to "fixture-response") },
            onSpiderMedia = { id, _ -> if (id == capability) arrayOf(200, "video/mp4", java.io.ByteArrayInputStream("fixture-media".toByteArray())) else null },
            lanAddress = { "127.0.0.1" }, managementPort = 0,
            managementKeyFile = File(tempFolder.root, "gateway-key"),
        )
        try {
            val phone = TvBoxPhoneFixture(checkNotNull(server.startManagement()).pairingUrl)
            assertEquals(401, phone.request("/api/spider/run", """{"call":{"action":"search"}}""", token = null).first)
            assertTrue(calls.isEmpty())
            assertTrue(phone.post("/api/spider/run", """{"call":{"action":"search"}}""").contains("fixture-response"))
            assertEquals("run", calls.single().first)
            assertEquals("search", Json.row(calls.single().second["call"])["action"])
            assertEquals(200, phone.request("/api/spider/media/$capability", token = null).first)
            assertEquals("fixture-media", phone.request("/api/spider/media/$capability", token = null).second)
            assertEquals(401, phone.request("/api/spider/private", token = null).first)
            assertEquals(400, phone.request("/api/spider/media/22345678-1234-1234-1234-123456789abc", token = null).first)
        } finally { server.stop() }
    }
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun `fixed phone management lasts beyond temporary pairing and restarts`() {
        var elapsed = 0L
        val routes = TvBoxStore(File(tempFolder.root, "routes.json"))
        val clouds = CloudDriveStore(File(tempFolder.root, "cloud.json"))
        val keyFile = File(tempFolder.root, "phone-key")
        fun createServer(port: Int) = TvBoxLanServer(
            tvBoxStore = routes,
            cloudStore = clouds,
            onPushRoute = { _, _, _ -> error("Unexpected import") },
            lanAddress = { "127.0.0.1" },
            elapsedNanos = { elapsed },
            managementKeyFile = keyFile,
            managementPort = port,
        )

        val server = createServer(0)
        val firstAccess = try {
            val access = checkNotNull(server.startManagement())
            val phone = TvBoxPhoneFixture(access.pairingUrl)
            assertEquals(true, Json.parseObject(phone.get("/api/status"))["rememberPairing"])
            assertEquals(401, phone.request("/api/status", token = null).first)
            val cloudPairing = server.startPairing(CloudDriveProvider.QUARK)
            val cloud = TvBoxPhoneFixture(cloudPairing.url)
            assertEquals(false, Json.parseObject(cloud.get("/api/status"))["rememberPairing"])
            elapsed += TimeUnit.HOURS.toNanos(24)
            assertEquals(403, cloud.request("/api/status").first)
            server.closePairing(cloudPairing)
            assertEquals(200, phone.request("/api/status").first)
            access
        } finally {
            server.stop()
        }

        val restarted = createServer(URI(firstAccess.address).port)
        try {
            val access = checkNotNull(restarted.startManagement())
            assertEquals(firstAccess.address, access.address)
            assertEquals(firstAccess.pairingUrl, access.pairingUrl)
            val oldPhone = TvBoxPhoneFixture(firstAccess.pairingUrl)
            assertEquals(200, TvBoxPhoneFixture(access.address).request("/api/status", token = oldPhone.token).first)
            val reset = checkNotNull(restarted.resetManagementPairing())
            assertEquals(access.address, reset.address)
            assertEquals(401, oldPhone.request("/api/status").first)
            assertEquals(200, TvBoxPhoneFixture(reset.pairingUrl).request("/api/status").first)
        } finally {
            restarted.stop()
        }
    }

    @Test
    fun `phone switches replace cached playback and preserve enabled route precedence`() = runBlocking {
        val routeFile = File(tempFolder.root, "routes.json")
        val routes = TvBoxStore(routeFile)
        routes.setEnabled(BUILTIN_DRPY_ID, false)
        val first = routes.upsertRoute("第一条", "https://first.example.org/tvbox.json", activate = false)
        val second = routes.upsertRoute("第二条", "https://second.example.org/tvbox.json", activate = false)
        val builtInRequests = AtomicInteger()
        val blockDefault = AtomicBoolean()
        val defaultStarted = CompletableDeferred<Unit>()
        val finishDefault = CompletableDeferred<Unit>()
        val firstUnavailable = AtomicBoolean()
        val custom = object : CustomRouteResolver {
            override fun hasActiveRoute() = routes.get().enabledRoutes().isNotEmpty()
            override fun enabledRouteOrder() = routes.get().enabledRouteOrder
            override suspend fun loadActiveConfig() = TvBoxConfig("https://example.org/", sites = routes.get().enabledRoutes().map {
                TvBoxSite("${it.id}:catalogue", it.name, 1, it.url, vodOnly = true)
            })
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(TvBoxVod(
                id = "1", name = admissionMovie.title, year = "2023", typeName = "电影", siteKey = site.key,
                playFrom = "mp4", playUrl = "正片\$https://${URI(site.api).host}/video.mp4",
            ))
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String): TvBoxPlayResult = error("Unexpected spider")
        }
        val catalogue = admissionCatalogue()
        val media = object : MediaFetcher {
            override suspend fun text(url: String, headers: Map<String, String>): Pair<String, String> = error("Unexpected playlist")
            override suspend fun open(url: String, headers: Map<String, String>) =
                if (firstUnavailable.get() && URI(url).host == "first.example.org") error("Source unavailable") else admissionResponse(url).first
        }
        val playback = PlaybackService(
            { admissionRules(listOf("builtin")) }, WarmMediaCache(),
            CatalogueFetcher { url, timeout ->
                builtInRequests.incrementAndGet()
                if (blockDefault.get()) {
                    defaultStarted.complete(Unit)
                    finishDefault.await()
                }
                catalogue.getJson(url, timeout)
            },
            searchGraceMs = 20L, mediaFetcher = media, customRoutes = custom,
        )
        val unsubscribe = routes.subscribe { playback.invalidateCaches() }
        val server = TvBoxLanServer(
            tvBoxStore = routes,
            cloudStore = CloudDriveStore(File(tempFolder.root, "cloud.json")),
            onPushRoute = { _, _, _ -> error("Unexpected import") },
            lanAddress = { "127.0.0.1" },
        )
        val builtin: String? = null
        val firstKey = "tvbox:${first.id}:catalogue"
        val secondKey = "tvbox:${second.id}:catalogue"
        try {
            val phone = TvBoxPhoneFixture(server.startPairing().url)
            fun setEnabled(id: String?, enabled: Boolean) {
                phone.post("/api/route/enabled", Json.stringify(linkedMapOf("id" to id, "enabled" to enabled)))
            }
            suspend fun picked() = withTimeout(5000) { playback.resolve(admissionMovie, 1).sourceKey }

            assertEquals(400, phone.request("/api/route/enabled", """{"id":123,"enabled":false}""").first)
            setEnabled(first.id, true)
            setEnabled(second.id, true)
            assertEquals("builtin", picked())
            val before = builtInRequests.get()

            setEnabled(builtin, false)
            val resumed = playback.prepareItem(admissionMovie, 1, resume = true)
            assertEquals(firstKey, playback.resolve(resumed, 1).sourceKey)
            assertEquals(before, builtInRequests.get())

            setEnabled(builtin, true)
            assertEquals(listOf(first.id, second.id, null), TvBoxStore(routeFile).get().enabledRouteOrder)
            assertEquals(firstKey, picked())

            firstUnavailable.set(true)
            playback.invalidateCaches()
            assertEquals(secondKey, picked())
            setEnabled(first.id, false)
            assertTrue(playback.sources(admissionMovie, 1, complete = true).list.none { it.key == firstKey })

            setEnabled(second.id, false)
            setEnabled(builtin, false)
            val error = runCatching { playback.prepareItem(admissionMovie, 1) }.exceptionOrNull()
            assertEquals(Copy.Extra.NO_ENABLED_ROUTES, error?.message)

            setEnabled(builtin, true)
            setEnabled(second.id, true)
            blockDefault.set(true)
            val inFlight = async { picked() }
            try {
                withTimeout(3000) { defaultStarted.await() }
                setEnabled(builtin, false)
            } finally {
                finishDefault.complete(Unit)
            }
            assertEquals(secondKey, inFlight.await())
        } finally {
            unsubscribe()
            server.stop()
        }
    }

    @Test
    fun `phone console saves edits and manages independent route and live switches`() {
        val routesFile = File(tempFolder.root, "routes.json")
        val livesFile = File(tempFolder.root, "lives.json")
        val routes = TvBoxStore(routesFile)
        val lives = LiveSourceStore(livesFile)
        val children = listOf(TvBoxSubRoute("主仓", "https://example.org/main.json"),
            TvBoxSubRoute("备用仓", "https://example.org/backup.json"))
        val refreshed = mutableListOf<String>()
        val server = TvBoxLanServer(
            tvBoxStore = routes,
            liveStore = lives,
            cloudStore = CloudDriveStore(File(tempFolder.root, "cloud.json")),
            onPushRoute = { _, _, _ -> error("Phone management uses save") },
            onSaveRoute = { id, name, url, raw ->
                TvBoxImportResult(route = routes.upsertRoute(name, url, rawJson = raw, isMultiRepo = true,
                    subRoutes = children, activeSubRouteUrl = children.first().url, siteCount = 2,
                    routeId = id, activate = false))
            },
            onRouteDetail = { mapOf("sites" to listOf(mapOf("name" to "示例片源", "api" to "https://example.org/api"))) },
            onBuiltInSources = { listOf("内置一线", "内置二线") },
            onSelectChild = { id, url -> routes.selectRoute(id, url, activate = false); null },
            onRefreshRoute = { refreshed.add(it); null },
            onSaveLive = { id, name, url, raw -> lives.upsertSource(name, url, rawText = raw, sourceId = id,
                channelCount = 56, groupCount = 4) },
            onRefreshLive = { refreshed.add(it) },
            onDeleteRoute = { routes.deleteRoute(it) },
            onDeleteLive = { lives.deleteSource(it) },
            lanAddress = { "127.0.0.1" },
        )
        try {
            val phone = TvBoxPhoneFixture(server.startPairing().url)
            val saved = Json.parseObject(phone.post("/api/route/save", """{"name":"客厅点播","url":"https://example.org/multi.json"}"""))
            val routeId = Json.text(saved["id"])!!
            assertFalse(routes.get().routes.single().enabled)
            assertTrue(phone.get("/api/route/default-sources").contains("内置二线"))
            assertTrue(phone.get("/api/route/detail?id=$routeId").contains("示例片源"))
            phone.post("/api/route/enabled", """{"id":"$routeId","enabled":true}""")
            assertTrue(routes.get().builtInEnabled)
            phone.post("/api/route/enabled", """{"id":null,"enabled":false}""")
            assertEquals(listOf(routeId), routes.get().enabledRoutes().map { it.id })
            phone.post("/api/route/save", """{"id":"$routeId","name":"客厅点播新","url":"https://example.org/edited.json"}""")
            assertEquals(routeId, routes.get().routes.single().id)
            assertTrue(routes.get().routes.single().enabled)
            phone.post("/api/route/child", """{"id":"$routeId","url":"${children.last().url}"}""")
            assertEquals(children.last().url, TvBoxStore(routesFile).get().routes.single().activeSubRouteUrl)
            val before = routes.get()
            assertEquals(400, phone.request("/api/route/child", """{"id":"$routeId","url":"https://other.example/config.json"}""").first)
            assertEquals(before, routes.get())
            phone.post("/api/route/refresh", """{"id":"$routeId"}""")
            assertEquals(listOf(routeId), refreshed)
            assertEquals(400, phone.request("/api/route/enabled", """{"id":"$routeId"}""").first)

            val live = Json.parseObject(phone.post("/api/live/save", """{"name":"客厅直播","url":"","rawJson":"#EXTM3U"}"""))
            val liveId = Json.text(live["id"])!!
            assertTrue(phone.get("/api/live/detail?id=$liveId").contains("#EXTM3U"))
            phone.post("/api/live/enabled", """{"id":"$liveId","enabled":false}""")
            phone.post("/api/live/save", """{"id":"$liveId","name":"新直播源","url":"https://example.org/live.m3u"}""")
            val reloaded = LiveSourceStore(livesFile).get().sources.single()
            assertEquals(liveId, reloaded.id)
            assertFalse(reloaded.enabled)
            assertEquals(null, reloaded.rawText)
            phone.post("/api/live/refresh", """{"id":"$liveId"}""")
            assertEquals(listOf(routeId, liveId), refreshed)
            assertEquals(401, phone.request("/api/live/delete", """{"id":"$liveId"}""", token = "old-token").first)
            assertEquals(1, lives.get().sources.size)
            phone.post("/api/live/delete", """{"id":"$liveId"}""")
            phone.post("/api/route/delete", """{"id":"$routeId"}""")
            assertTrue(lives.get().sources.isEmpty())
            assertTrue(routes.get().routes.isEmpty())
        } finally {
            server.stop()
        }
    }

    @Test
    fun `phone route primary endpoint promotes route precedence and status reports pending plugins`() {
        val routesFile = File(tempFolder.root, "routes.json")
        val routes = TvBoxStore(routesFile)
        routes.setEnabled(BUILTIN_DRPY_ID, false)
        val custom = routes.upsertRoute("自定义线路", "https://custom.example.org/tvbox.json", activate = false)
        routes.setEnabled(custom.id, true)
        assertEquals(listOf(null, custom.id), routes.get().enabledRouteOrder)

        val server = TvBoxLanServer(
            tvBoxStore = routes,
            cloudStore = CloudDriveStore(File(tempFolder.root, "cloud.json")),
            onPushRoute = { _, _, _ -> error("Unexpected import") },
            onPromoteRoute = { routes.promoteRoute(it) },
            pendingPluginCount = { if (it.id == custom.id) 2 else 0 },
            lanAddress = { "127.0.0.1" },
        )
        try {
            val phone = TvBoxPhoneFixture(server.startPairing().url)
            val status = Json.parseObject(phone.get("/api/status"))
            val routeList = Json.list(status["routes"]).map { Json.row(it) }
            assertEquals(2L, (routeList.single()["pendingPlugins"] as Number).toLong())

            phone.post("/api/route/primary", """{"id":"${custom.id}"}""")
            assertEquals(listOf(custom.id, null), TvBoxStore(routesFile).get().enabledRouteOrder)

            phone.post("/api/route/primary", """{"id":null}""")
            assertEquals(listOf(null, custom.id), TvBoxStore(routesFile).get().enabledRouteOrder)

            assertEquals(400, phone.request("/api/route/primary", """{"id":"missing"}""").first)
            assertEquals(400, phone.request("/api/route/primary", """{"id":123}""").first)
        } finally {
            server.stop()
        }
    }

    @Test
    fun `phone drpy upload validates canonicalizes and rejects unsupported configs`() {
        val routes = TvBoxStore(File(tempFolder.root, "drpy-routes.json"))
        val saved = ArrayList<String>()
        val server = TvBoxLanServer(
            tvBoxStore = routes,
            cloudStore = CloudDriveStore(File(tempFolder.root, "cloud.json")),
            onPushRoute = { _, _, _ -> error("Unexpected push") },
            onSaveRoute = { id, name, url, raw ->
                saved.add(raw.orEmpty())
                val config = TvBoxConfigParser.parseDrpy(raw.orEmpty())
                TvBoxImportResult(route = routes.upsertRoute(name, url, rawJson = raw, siteCount = config.sites.size,
                    activate = false, routeId = id))
            },
            lanAddress = { "127.0.0.1" },
        )
        try {
            val phone = TvBoxPhoneFixture(server.startPairing().url)
            val single = """{"name":"单站规则","sites":[{"key":"mine","name":"我的源","type":3,"api":"assets://panda/drpy.js","searchable":1,"ext":{"script":"var rule = { title: '我的源' };"}}]}"""
            assertEquals(401, phone.request("/api/drpy/save", Json.stringify(mapOf("rawJson" to single)), token = null).first)
            assertTrue(saved.isEmpty())
            assertTrue(routes.get().routes.isEmpty())

            val savedSingle = Json.parseObject(phone.post("/api/drpy/save", Json.stringify(mapOf("name" to "客厅 DRPY", "rawJson" to single))))
            assertEquals(true, savedSingle["ok"])
            assertEquals(1L, (savedSingle["siteCount"] as Number).toLong())
            val singleRoute = routes.get().routes.single()
            assertEquals(Json.text(savedSingle["id"]), singleRoute.id)
            assertEquals("客厅 DRPY", singleRoute.name)
            assertEquals("", singleRoute.url)
            assertFalse(singleRoute.enabled)
            assertEquals(1, singleRoute.siteCount)
            val singleCanonical = Json.parseObject(requireNotNull(singleRoute.rawJson))
            val singleSite = Json.row(Json.list(singleCanonical["sites"]).single())
            assertEquals("mine", Json.text(singleSite["key"]))
            assertEquals("assets://panda/drpy.js", Json.text(singleSite["api"]))
            assertEquals("var rule = { title: '我的源' };", Json.row(singleSite["ext"])["script"])
            assertFalse(singleCanonical.containsKey("spider"))

            val multi = """
                {
                  // 用户自编多站规则
                  "name": "多站规则",
                  "sites": [
                    {"key": "one", "name": "一号", "type": 3, "api": "assets://panda/drpy.js", "ext": {"script": "var rule = { title: '一号' };"}},
                    {"key": "two", "name": "二号", "type": 3, "api": "https://rules.example.org/custom.mjs?rev=1", "searchable": 0, "ext": "{\"token\":\"abc\"}"},
                  ],
                }
            """.trimIndent()
            val savedMulti = Json.parseObject(phone.post("/api/drpy/save", Json.stringify(mapOf("rawJson" to multi))))
            assertEquals(2L, (savedMulti["siteCount"] as Number).toLong())
            assertEquals("多站规则", Json.text(savedMulti["name"]))
            val multiRoute = routes.get().routes.first { it.id == Json.text(savedMulti["id"]) }
            assertEquals("多站规则", multiRoute.name)
            assertEquals(2, multiRoute.siteCount)
            val multiCanonical = Json.parseObject(requireNotNull(multiRoute.rawJson))
            val multiSites = Json.list(multiCanonical["sites"]).map { Json.row(it) }
            assertEquals(listOf("one", "two"), multiSites.map { Json.text(it["key"]) })
            assertEquals("assets://panda/drpy.js", Json.text(multiSites[0]["api"]))
            assertEquals("https://rules.example.org/custom.mjs?rev=1", Json.text(multiSites[1]["api"]))
            assertEquals(0L, (multiSites[1]["searchable"] as Number).toLong())

            val beforeRejected = saved.size
            val badConfigs = listOf(
                """{"sites":[{"key":"cms","type":1,"api":"https://example.org/api.php/provide/vod/"}]}""",
                """{"spider":"https://evil.example.org/a.jar","sites":[{"key":"jar","type":3,"api":"csp_Evil","jar":"https://evil.example.org/a.jar"}]}""",
                """{"sites":[{"key":"asset","type":3,"api":"assets://panda/other.js"}]}""",
                """{"sites":[{"key":"missing","type":3,"api":"assets://panda/drpy.js"}]}""",
                """{"sites":[{"key":"local","type":3,"api":"http://127.0.0.1/rule.js"}]}""",
                """{"sites":[{"key":"dup","type":3,"api":"https://rules.example.org/a.js"},{"key":"dup","type":3,"api":"https://rules.example.org/b.js"}]}""",
            )
            for (bad in badConfigs) {
                val response = phone.request("/api/drpy/save", Json.stringify(mapOf("rawJson" to bad)))
                assertEquals(400, response.first)
                assertEquals(false, Json.parseObject(response.second)["ok"])
                assertEquals(beforeRejected, saved.size)
                assertEquals(2, routes.get().routes.size)
            }
            val oversize = "{\"sites\":[{\"key\":\"big\",\"type\":3,\"api\":\"assets://panda/drpy.js\",\"ext\":{\"script\":\"" + "a".repeat(2 * 1024 * 1024) + "\"}}]}"
            val oversizeResponse = phone.request("/api/drpy/save", Json.stringify(mapOf("rawJson" to oversize)))
            assertEquals(400, oversizeResponse.first)
            assertEquals(beforeRejected, saved.size)
            assertEquals(2, routes.get().routes.size)
            assertEquals(400, phone.request("/api/drpy/save", """{"name":"空"}""").first)
            assertEquals(beforeRejected, saved.size)
            assertEquals(2, routes.get().routes.size)

            val script = "\uFEFF// 站点\nconst rule = { title: '手机站', host: 'https://video.example.org' };\n"
            val payload = Json.stringify(mapOf("name" to "手机上传", "script" to script))
            assertEquals(401, phone.request("/api/drpy/save", payload, token = null).first)
            for (bad in listOf(single, "", "https://example.org/route.js", "export default dual({})", "var rule = {")) {
                assertEquals(400, phone.request("/api/drpy/save", Json.stringify(mapOf("script" to bad))).first)
            }
            assertEquals(beforeRejected, saved.size)
            val upload = Json.parseObject(phone.post("/api/drpy/save", payload))
            assertEquals("手机上传", upload["name"])
            val id = requireNotNull(Json.text(upload["id"]))
            val route = routes.get().routes.single { it.id == id }
            val site = TvBoxConfigParser.parseDrpy(requireNotNull(route.rawJson)).sites.single()
            assertEquals("手机站", site.name)
            assertEquals(script, Json.parseObject(site.ext)["script"])
            val edit = Json.stringify(mapOf("id" to id, "script" to script.replace("手机站", "新站名")))
            assertEquals(id, Json.parseObject(phone.post("/api/drpy/save", edit))["id"])
            assertEquals("新站名", routes.get().routes.single { it.id == id }.name)
            assertEquals(3, routes.get().routes.size)
        } finally {
            server.stop()
        }
    }

    @Test
    fun `phone status and detail expose built in drpy and controls use the official route id`() {
        val routesFile = File(tempFolder.root, "official-drpy-routes.json")
        val routes = TvBoxStore(routesFile)
        val detailIds = ArrayList<String>()
        val server = TvBoxLanServer(
            tvBoxStore = routes,
            cloudStore = CloudDriveStore(File(tempFolder.root, "cloud.json")),
            onPushRoute = { _, _, _ -> error("Unexpected import") },
            onRouteDetail = { id ->
                detailIds.add(id)
                mapOf(
                    "sites" to listOf(mapOf("name" to "爱看（官方）", "api" to "assets://panda/drpy.js")),
                    "configText" to """{"name":"爱看","sites":[{"api":"assets://panda/drpy.js"}]}""",
                )
            },
            lanAddress = { "127.0.0.1" },
        )
        try {
            val phone = TvBoxPhoneFixture(server.startPairing().url)
            val initial = Json.parseObject(phone.get("/api/status"))
            assertEquals(true, initial["drpyEnabled"])
            assertEquals(listOf(BUILTIN_DRPY_ID, null), Json.list(initial["enabledRouteOrder"]))
            assertEquals(true, initial["builtInEnabled"])

            val detail = Json.row(Json.parseObject(phone.get("/api/route/detail?id=$BUILTIN_DRPY_ID"))["detail"])
            assertEquals(BUILTIN_DRPY_ID, Json.text(detail["id"]))
            assertEquals("内置 DRPY 线路", Json.text(detail["name"]))
            assertEquals(true, detail["enabled"])
            assertEquals(true, detail["builtIn"])
            val site = Json.row(Json.list(detail["sites"]).single())
            assertEquals("爱看（官方）", Json.text(site["name"]))
            assertEquals("assets://panda/drpy.js", Json.text(site["api"]))
            assertEquals("""{"name":"爱看","sites":[{"api":"assets://panda/drpy.js"}]}""", Json.text(detail["configText"]))
            assertEquals(listOf(BUILTIN_DRPY_ID), detailIds)

            phone.post("/api/route/enabled", """{"id":"$BUILTIN_DRPY_ID","enabled":false}""")
            assertFalse(routes.get().drpyEnabled)
            assertTrue(routes.get().builtInEnabled)
            val disabledStatus = Json.parseObject(phone.get("/api/status"))
            assertEquals(false, disabledStatus["drpyEnabled"])
            assertEquals(listOf(null), Json.list(disabledStatus["enabledRouteOrder"]))
            val disabledDetail = Json.row(Json.parseObject(phone.get("/api/route/detail?id=$BUILTIN_DRPY_ID"))["detail"])
            assertEquals(false, disabledDetail["enabled"])

            phone.post("/api/route/enabled", """{"id":"$BUILTIN_DRPY_ID","enabled":true}""")
            assertTrue(routes.get().drpyEnabled)
            assertEquals(listOf(BUILTIN_DRPY_ID, null), routes.get().enabledRouteOrder)

            val custom = routes.upsertRoute("自定义线路", "https://custom.example.org/tvbox.json", activate = false)
            routes.setEnabled(custom.id, true)
            assertEquals(listOf(BUILTIN_DRPY_ID, null, custom.id), routes.get().enabledRouteOrder)
            phone.post("/api/route/primary", """{"id":null}""")
            assertEquals(listOf(null, BUILTIN_DRPY_ID, custom.id), TvBoxStore(routesFile).get().enabledRouteOrder)
            phone.post("/api/route/primary", """{"id":"$BUILTIN_DRPY_ID"}""")
            assertEquals(listOf(BUILTIN_DRPY_ID, null, custom.id), TvBoxStore(routesFile).get().enabledRouteOrder)
            val finalStatus = Json.parseObject(phone.get("/api/status"))
            assertEquals(true, finalStatus["drpyEnabled"])
            assertEquals(listOf(BUILTIN_DRPY_ID, null, custom.id), Json.list(finalStatus["enabledRouteOrder"]))
            assertEquals(listOf(BUILTIN_DRPY_ID, BUILTIN_DRPY_ID), detailIds)
        } finally {
            server.stop()
        }
    }
}
