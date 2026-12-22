package app.panda.tv.tvbox

import app.panda.tv.model.Json
import app.panda.tv.model.MediaItem
import app.panda.tv.model.MediaType
import app.panda.tv.net.PublicResponse
import app.panda.tv.playback.CatalogueFetcher
import app.panda.tv.playback.MediaFetcher
import app.panda.tv.playback.PlaySource
import app.panda.tv.playback.PlaybackMatchers
import app.panda.tv.playback.PlaybackService
import app.panda.tv.playback.PublicMediaScope
import app.panda.tv.playback.SourceRules
import app.panda.tv.playback.DefaultSourcesUnavailable
import app.panda.tv.playback.WarmMediaCache
import kotlinx.coroutines.runBlocking
import okio.ByteString.Companion.encodeUtf8
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

class TvBoxCoreTest {
    @Test
    fun `legacy minus one proxy ports bind to the approved plugin host`() {
        assertEquals("do=jar&url=encoded", TvBoxSpiderRuntime.localProxyQuery("http://127.0.0.1:-1/proxy?do=jar&url=encoded"))
        assertEquals("", TvBoxSpiderRuntime.localProxyQuery("http://localhost:9978/proxy"))
        assertNull(TvBoxSpiderRuntime.localProxyQuery("https://public.example.org/proxy?do=jar"))
        assertNull(TvBoxSpiderRuntime.localProxyQuery("http://127.0.0.1:9978/proxy-other?do=jar"))
    }

    @Test
    fun `host proxy shim exposes the bound port to guarded spiders`() {
        val original = com.github.catvod.Proxy.getPort()
        try {
            com.github.catvod.Proxy.setPort(34567)
            assertEquals(34567, com.github.catvod.Proxy.getPort())
            assertTrue(com.github.catvod.Proxy.getUrl(true).startsWith("http://127.0.0.1:34567/proxy"))
            com.github.catvod.Proxy.setPort(-1)
            assertEquals(34567, com.github.catvod.Proxy.getPort())
        } finally {
            com.github.catvod.Proxy.setPort(original)
        }
    }

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun `the new entry limit preserves every saved route and live source and still allows edits`() {
        val routesFile = File(tempFolder.root, "routes.json")
        val liveFile = File(tempFolder.root, "live.json")
        val routes = TvBoxStore(routesFile)
        val live = LiveSourceStore(liveFile)
        repeat(32) { i ->
            routes.upsertRoute("线路 $i", "https://example.org/route/$i")
            live.upsertSource("直播 $i", "https://example.org/live/$i")
        }
        val savedRoutes = routes.get()
        val savedLive = live.get()
        assertTrue(runCatching { routes.upsertRoute("超出", "https://example.org/route/new") }
            .exceptionOrNull()?.message.orEmpty().contains("32"))
        assertTrue(runCatching { live.upsertSource("超出", "https://example.org/live/new") }
            .exceptionOrNull()?.message.orEmpty().contains("32"))
        assertEquals(savedRoutes, TvBoxStore(routesFile).get())
        assertEquals(savedLive, LiveSourceStore(liveFile).get())
        assertEquals(savedRoutes.routes.last().id, routes.upsertRoute("新名称", savedRoutes.routes.last().url).id)
        assertEquals(savedLive.sources.last().id, live.upsertSource("新名称", savedLive.sources.last().url).id)
        assertEquals(32, routes.get().routes.size)
        assertEquals(32, live.get().sources.size)
    }

    @Test
    fun `remembering a channel updates a separate file and reads the previous format`() {
        val file = File(tempFolder.root, "live.json")
        val initial = """{"lastChannelId":"legacy","sources":[]}"""
        file.writeText(initial)
        val live = LiveSourceStore(file)
        assertEquals("legacy", live.get().lastChannelId)
        live.rememberChannel("changed")
        assertEquals(initial, file.readText())
        assertEquals("changed", LiveSourceStore(file).get().lastChannelId)
        live.rememberChannel(null)
        assertNull(LiveSourceStore(file).get().lastChannelId)
    }

    @Test
    fun `parses wex and facat style single-repo configs with comments, trailing commas, and spider md5`() {
        val raw = """
            // TVBox sample config
            {
              "spider": "https://img.example.com/spider.png;md5;3f9b9cac793a3e9b818131c8a7208800",
              "wallpaper": "https://wall.example.com/",
              "danmaku": "http://127.0.0.1:9978/proxy?do=danmaku&name={name}",
              "headers": [
                {"host": "cdn.example.com", "header": {"User-Agent": "okhttp/Mod-1.5"}}
              ],
              "sites": [
                {
                  "key": "Wexconfig",
                  "name": "配置中心",
                  "type": 3,
                  "api": "csp_PanConfigGuard",
                  "searchable": 0
                },
                {
                  "key": "csp_Duopan",
                  "name": "蜡笔影视",
                  "type": 3,
                  "api": "csp_Duopan",
                  "ext": {"site_urls": ["http://example.fun"]},
                },
                {
                  "key": "cms_local",
                  "name": "资源站",
                  "type": 1,
                  "api": "./api.php/provide/vod",
                  "searchable": 1,
                },
              ],
            }
        """.trimIndent()

        val parsed = TvBoxConfigParser.parse(raw.toByteArray(Charsets.UTF_8), "https://6296.kstore.vip/facat.json")
        assertTrue(parsed is ParsedTvBoxPayload.SingleConfig)
        val cfg = (parsed as ParsedTvBoxPayload.SingleConfig).config
        assertEquals("https://img.example.com/spider.png", cfg.spider)
        assertEquals("3f9b9cac793a3e9b818131c8a7208800", cfg.spiderMd5)
        assertEquals(3, cfg.sites.size)
        assertFalse(cfg.sites[0].searchable)
        assertTrue(cfg.sites[1].ext.contains("example.fun"))
        assertEquals("https://6296.kstore.vip/api.php/provide/vod", cfg.sites[2].api)
        assertEquals(1, cfg.hostHeaders.size)
        assertEquals("okhttp/Mod-1.5", cfg.hostHeaders[0].headers["User-Agent"])
    }

    @Test
    fun `parses multi-repo urls, polyglot base64, and TVBox AES hex formats`() {
        val multiJson = """{"urls":[{"name":"肥猫","url":"https://6296.kstore.vip/facat.json"},{"name":"王二小","url":"./wex.json"}]}"""
        val polyglot = ("PNGFAKEHEADER**" + multiJson.encodeUtf8().base64()).toByteArray(Charsets.UTF_8)
        val parsedMulti = TvBoxConfigParser.parse(polyglot, "https://d.kstore.dev/download/9280/repo.json")
        assertTrue(parsedMulti is ParsedTvBoxPayload.MultiRepo)
        val routes = (parsedMulti as ParsedTvBoxPayload.MultiRepo).subRoutes
        assertEquals(2, routes.size)
        assertEquals("肥猫", routes[0].name)
        assertEquals("https://d.kstore.dev/download/9280/wex.json", routes[1].url)

        // AES-128-CBC hex TVBox encryption round-trip
        val plain = """{"sites":[{"key":"aes_site","name":"加密线路","type":1,"api":"https://a.example.com/vod"}]}"""
        val keyRaw = "pandakey"
        val ivRaw = "1700000000000" // 13 chars = 26 hex chars
        val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
        cipher.init(
            Cipher.ENCRYPT_MODE,
            SecretKeySpec(keyRaw.padEnd(16, '0').toByteArray(Charsets.UTF_8), "AES"),
            IvParameterSpec(ivRaw.padEnd(16, '0').toByteArray(Charsets.UTF_8)),
        )
        val encHex = cipher.doFinal(plain.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
        val keyHex = keyRaw.toByteArray(Charsets.UTF_8).joinToString("") { "%02x".format(it) }
        val ivHex = ivRaw.toByteArray(Charsets.UTF_8).joinToString("") { "%02x".format(it) }
        val tvboxHex = "2423${keyHex}2324${encHex}${ivHex}"
        val decrypted = TvBoxConfigParser.parse(tvboxHex.toByteArray(Charsets.UTF_8), "https://enc.example.com/c.json")
        assertTrue(decrypted is ParsedTvBoxPayload.SingleConfig)
        assertEquals("aes_site", (decrypted as ParsedTvBoxPayload.SingleConfig).config.sites.single().key)
    }

    @Test
    fun `parses MacCMS XML, play lines, and polyglot spider ZIP offset`() {
        val xml = """
            <rss><class><ty id="1">电影</ty><ty id="2">剧集</ty></class>
            <list><video><id>42</id><name><![CDATA[三体]]></name><year>2023</year>
            <dl><dd flag="线路A"><![CDATA[第1集${'$'}https://a.com/1.m3u8#第2集${'$'}https://a.com/2.m3u8]]></dd></dl>
            </video></list></rss>
        """.trimIndent()
        val parsed = TvBoxSpiderRuntime.parseXmlVodPayload(xml, "xml_site")
        assertEquals(2, parsed.categories.size)
        assertEquals(1, parsed.items.size)
        val lines = TvBoxSpiderRuntime.parsePlayLines(parsed.items[0].playFrom, parsed.items[0].playUrl)
        assertEquals(1, lines.size)
        assertEquals("线路A", lines[0].flag)
        assertEquals(2, lines[0].episodes.size)
        assertEquals("https://a.com/2.m3u8", lines[0].episodes[1].url)

        val prefixed = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x50, 0x4B, 0x03, 0x04, 0x14, 0x00)
        val extracted = TvBoxSpiderRuntime.extractZipPayload(prefixed)
        assertEquals(6, extracted.size)
        assertEquals(0x50.toByte(), extracted[0])
        assertEquals(0x4B.toByte(), extracted[1])
    }

    @Test
    fun `TVBox HLS play flags identify extensionless local proxy streams`() {
        val proxy = "http://127.0.0.1:9978/proxy?do=stream"
        assertEquals("hls", PlaybackMatchers.tvBoxStreamFormat(proxy, "dyttm3u8"))
        assertEquals("mp4", PlaybackMatchers.tvBoxStreamFormat(proxy, "云盘原画"))
        assertEquals("mp4", PlaybackMatchers.tvBoxStreamFormat("https://media.example.org/file.mp4", "dyttm3u8"))
    }

    @Test
    fun `normalizes internationalized route hosts and rejects credentials`() {
        val ascii = "http://www.xn--sss604efuw.net/tv"
        assertEquals(listOf(ascii), TvBoxVodImport.addresses("http://www.饭太硬.net/tv#配置\n$ascii"))
        assertEquals(listOf("https://xn--sss604efuw.net:8443/tv?version=2"),
            TvBoxVodImport.addresses("饭太硬.net:8443/tv?version=2"))
        assertTrue(runCatching { TvBoxVodImport.addresses("https://user@饭太硬.net/tv") }.isFailure)
    }

    @Test
    fun `mixes a TVBox multi repository with a CMS portal and preserves direct sites after a child switch`() {
        val origin = "https://repo.example.org"
        val input = "$origin/catalogues.json\nportal.example.org"
        val json = """{"pagecount":1,"list":[{"vod_id":1,"vod_name":"测试","vod_play_url":"正片${'$'}https://media.example.org/1.m3u8"}]}"""
        val xml = """<rss><list pagecount="1"><video><id>2</id><name>测试</name><dl><dd flag="hls"><![CDATA[正片${'$'}https://media.example.org/2.m3u8?sign=value${'$'}seacms]]></dd></dl></video></list></rss>"""
        val requests = mutableListOf<String>()
        val fetch: (String, Map<String, String>) -> Pair<String, String> = { url, _ ->
            val address = java.net.URI(url)
            val path = address.path.orEmpty()
            requests += path
            val body = when (address.host to path) {
                "repo.example.org" to "/catalogues.json" -> """{"storeHouse":[{"sourceName":"工具","sourceUrl":"/none.json"},{"sourceName":"主","sourceUrl":"/main.json"},{"sourceName":"备用","sourceUrl":"/backup.json"}]}"""
                "repo.example.org" to "/none.json" -> """{"lives":[{"name":"直播","url":"/live.m3u"}]}"""
                "repo.example.org" to "/main.json", "repo.example.org" to "/backup.json" -> """{
                    "sites":[{"name":"仓库点播","type":"1","api":"${if (path == "/main.json") "/vod" else "/other-vod"}"},
                      {"name":"列表","type":1,"api":"/channels"},{"name":"插件","type":3,"api":"/plugin"},
                      {"name":"停用","type":1,"api":"/disabled","searchable":false}],
                    "parses":[{"url":"$origin/parser"}],"lives":[{"url":"$origin/live.m3u"}]
                }"""
                "repo.example.org" to "/vod", "repo.example.org" to "/other-vod" -> json
                "repo.example.org" to "/channels" -> """{"list":[{"id":2,"name":"频道"}]}"""
                "portal.example.org" to "" -> """<!doctype html><a href="/index.php/help.html">采集帮助</a>"""
                "portal.example.org" to "/index.php/help.html" -> """<!doctype html><a href="https://api.example.org/api.php/Seacms/vod/?ac=list&amp;from=fixture">XML</a>"""
                "api.example.org" to "/api.php/Seacms/vod/" -> xml
                else -> throw IllegalArgumentException("Unexpected request: $url")
            }
            body to url
        }

        val imported = TvBoxVodImport.prepare(TvBoxVodImport.addresses(input), null, fetch)
        val xmlApi = "https://api.example.org/api.php/Seacms/vod/?from=fixture"
        assertEquals(listOf(xmlApi, "$origin/vod"), imported.sites.map { it.api })
        assertEquals("$origin/main.json", imported.child?.url)
        assertEquals(listOf("主", "备用"), imported.children.map { it.name })
        assertTrue(requests.none { it in setOf("/live.m3u", "/parser", "/plugin", "/disabled") })
        val record = TvBoxSpiderRuntime.parseXmlVodPayload(xml, "").items.single()
        assertEquals("https://media.example.org/2.m3u8?sign=value", PlaybackMatchers.parseLines(record.playFrom, record.playUrl).single().episodes.single().url)

        val file = File(tempFolder.root, "mixed-vod-routes.json")
        val store = TvBoxStore(file)
        val saved = store.upsertRoute(
            "线路 A", input, TvBoxVodImport.encode(imported.baseSites), isMultiRepo = true, subRoutes = imported.children,
            activeSubRouteUrl = imported.child?.url, siteCount = imported.sites.size, vodOnly = true,
            vodChildJson = TvBoxVodImport.encode(imported.childSites),
        )
        val alternateUrl = "$origin/backup.json"
        val alternate = TvBoxVodImport.read(alternateUrl, fetch).sites
        store.selectRoute(saved.id, alternateUrl, TvBoxVodImport.encode(alternate), siteCount = 2, expected = saved)
        val restored = TvBoxStore(file).get().activeRoute()!!
        assertEquals(input, restored.url)
        assertEquals(alternateUrl, restored.effectiveUrl())
        val sites = TvBoxVodImport.merge(listOf(TvBoxVodImport.savedSites(restored.rawJson), TvBoxVodImport.savedSites(restored.vodChildJson)))
        assertEquals(listOf(xmlApi, "$origin/other-vod"), sites.map { it.api })
        assertEquals(imported.sites.first().key, sites.first().key)
    }

    @Test
    fun `repairs an incomplete CMS path and preserves filters`() {
        val input = "example.org/library/api.php/provide?from=m3u8&ac=list"
        val base = "https://example.org/library/api.php/provide/vod/"
        val imported = TvBoxVodImport.prepare(TvBoxVodImport.addresses(input), null) { url, _ ->
            val body = if (url.startsWith(base)) """{"list":[{"vod_id":1,"vod_name":"测试"}]}""" else "<!doctype html>"
            body to url
        }
        assertEquals("${base}?from=m3u8", imported.sites.single().api)
    }

    @Test
    fun `recognizes a custom CMS path and requires a searchable catalogue`() {
        val address = "https://example.org/catalogue"
        val json = """{"list":[{"vod_id":1,"vod_name":"测试"}]}"""
        val parsed = TvBoxConfigParser.parse(json.toByteArray(), address) as ParsedTvBoxPayload.SingleConfig
        assertTrue(parsed.config.vodOnly)
        val result = TvBoxVodImport.read(address) { url, _ ->
            val body = when {
                url == address -> json
                "wd=" in url -> "暂不支持搜索"
                else -> "<!doctype html>"
            }
            body to url
        }
        assertTrue(result.sites.isEmpty())
    }

    @Test
    fun `persists TVBox routes and shares cloud files only for the approved plugin`() {
        val routeFile = File(tempFolder.root, "tvbox-routes.json")
        val store = TvBoxStore(routeFile)
        val r1 = store.upsertRoute(
            name = "王二小",
            url = "https://d.kstore.dev/download/9280/wex.json",
            siteCount = 95,
        )
        val r2 = store.upsertRoute(
            name = "多仓测试",
            url = "https://repo.example.com/multi.json",
            isMultiRepo = true,
            subRoutes = listOf(
                TvBoxSubRoute("肥猫", "https://6296.kstore.vip/facat.json"),
                TvBoxSubRoute("王二小", "https://d.kstore.dev/download/9280/wex.json"),
            ),
        )
        assertEquals(r2.id, store.get().activeRouteId)
        store.selectRoute(r2.id, "https://d.kstore.dev/download/9280/wex.json")
        store.selectSite("csp_Duopan")

        val reloaded = TvBoxStore(routeFile)
        assertEquals(2, reloaded.get().routes.size)
        assertEquals("https://d.kstore.dev/download/9280/wex.json", reloaded.get().activeRoute()?.effectiveUrl())
        assertEquals("csp_Duopan", reloaded.get().activeSiteKey)
        reloaded.deleteRoute(r2.id)
        assertEquals(r1.id, reloaded.get().activeRouteId)

        reloaded.useBuiltIn()
        assertNull(reloaded.get().activeRouteId)
        assertNull(reloaded.get().activeRoute())
        val afterBuiltIn = TvBoxStore(routeFile)
        assertNull(afterBuiltIn.get().activeRouteId)
        assertNull(afterBuiltIn.get().activeRoute())
        assertEquals(1, afterBuiltIn.get().routes.size)

        val syncDir = tempFolder.newFolder("spider-sync")
        val cloudFile = File(tempFolder.root, "cloud-drives.json")
        val cloudStore = CloudDriveStore(cloudFile)
        cloudStore.save(CloudDriveProvider.QUARK, "__pus=abc123; __puus=xyz789", "测试用户")
        cloudStore.save(CloudDriveProvider.ALIPAN, "refresh-token-1234567890", "阿里用户")

        assertTrue(syncDir.list().orEmpty().isEmpty())
        SpiderCloudFiles.sync(syncDir, cloudStore.all())
        assertEquals("__pus=abc123; __puus=xyz789", File(syncDir, "TV/quark_cookie.txt").readText())
        assertEquals("__pus=abc123; __puus=xyz789", File(syncDir, ".quark").readText())
        assertEquals("__pus=abc123; __puus=xyz789", File(syncDir, "TV/.quark").readText())
        assertEquals("refresh-token-1234567890", File(syncDir, "TV/token.txt").readText())
        assertEquals("refresh-token-1234567890", File(syncDir, ".aliyun").readText())
        assertTrue(File(syncDir, "TV/cloud_drives.json").readText().contains("refresh-token-1234567890"))
        val secondPlugin = tempFolder.newFolder("second-plugin")
        SpiderCloudFiles.sync(secondPlugin, emptyMap())
        assertTrue(secondPlugin.list().orEmpty().isEmpty())
        val reloadedCloud = CloudDriveStore(cloudFile)
        assertEquals("测试用户", reloadedCloud.get(CloudDriveProvider.QUARK)?.userName)
        reloadedCloud.remove(CloudDriveProvider.QUARK)
        SpiderCloudFiles.sync(syncDir, reloadedCloud.all())
        assertNull(reloadedCloud.get(CloudDriveProvider.QUARK))
        assertFalse(File(syncDir, "TV/quark_cookie.txt").exists())
        assertFalse(File(syncDir, ".quark").exists())
        assertFalse(File(syncDir, "TV/.quark").exists())
        SpiderCloudFiles.sync(syncDir, emptyMap())
        assertFalse(File(syncDir, "TV/token.txt").exists())
        assertFalse(File(syncDir, "TV/cloud_drives.json").exists())
        assertNotNull(reloadedCloud.get(CloudDriveProvider.ALIPAN))
    }

    @Test
    fun `parses CloudDriveAuth CAS token and Alipan confirmed payload`() {
        val casRoot = mapOf("data" to mapOf("members" to mapOf("token" to "tok_quark_999")))
        assertEquals("tok_quark_999", CloudDriveAuth.parseCasToken(casRoot))

        val bizJson = """{"pds_login_result":{"refreshToken":"ali_rt_abcdef","nickName":"PandaUser"}}"""
        val pollRoot = mapOf(
            "content" to mapOf(
                "data" to mapOf(
                    "qrCodeStatus" to "CONFIRMED",
                    "bizExt" to bizJson.encodeUtf8().base64(),
                )
            )
        )
        val res = CloudDriveAuth.parseAlipanPollResponse(pollRoot)
        assertTrue(res is QrPollResult.Confirmed)
        val confirmed = res as QrPollResult.Confirmed
        assertEquals("ali_rt_abcdef", confirmed.credential)
        assertEquals("PandaUser", confirmed.userName)
    }

    @Test
    fun `paired LAN console manages routes and cloud settings while the player proxy remains local`() {
        val routeStore = TvBoxStore(File(tempFolder.root, "lan-routes.json"))
        val cloudStore = CloudDriveStore(File(tempFolder.root, "lan-cloud.json"))
        var elapsed = 0L
        val server = TvBoxLanServer(
            tvBoxStore = routeStore,
            cloudStore = cloudStore,
            onPushRoute = { name, url, rawJson ->
                TvBoxImportResult(route = routeStore.upsertRoute(name = name, url = url, rawJson = rawJson, siteCount = 40))
            },
            onUseBuiltIn = { routeStore.useBuiltIn() },
            onCloudSaved = { provider, cred, user -> cloudStore.save(provider, cred, user) },
            onCloudDeleted = { provider -> cloudStore.remove(provider) },
            onProxyRequest = { params ->
                if (params["do"] == "ping") arrayOf(200, "text/plain", ByteArrayInputStream("pong".toByteArray()))
                else null
            },
            lanAddress = { "127.0.0.1" },
            elapsedNanos = { elapsed },
        )
        val proxyPort = server.startProxy(0)
        try {
            val pairing = server.startPairing(CloudDriveProvider.QUARK)
            val phone = TvBoxPhoneFixture(pairing.url)
            assertTrue(pairing.url.endsWith("&cloud=quark"))
            assertTrue(phone.get("/").contains("Panda TV 手机管理"))
            assertEquals(401, phone.request("/api/status", token = null).first)
            assertEquals(401, phone.request("/api/route/builtin", "{}", token = "other-session").first)
            assertEquals(404, phone.request("/proxy").first)
            assertEquals(404, TvBoxPhoneFixture("http://127.0.0.1:$proxyPort/").request("/api/status").first)
            val pushRes = phone.post(
                "/api/route/push",
                """{"name":"肥猫","url":"https://6296.kstore.vip/facat.json"}""",
            )
            assertTrue(pushRes.contains("\"ok\":true"))
            assertEquals("https://6296.kstore.vip/facat.json", routeStore.get().activeRoute()?.url)

            val cloudRes = phone.post(
                "/api/cloud/save",
                """{"provider":"quark","userName":"手机推送","credential":"__pus=hello_world_123"}""",
            )
            assertTrue(cloudRes.contains("\"ok\":true"))
            assertEquals("__pus=hello_world_123", cloudStore.get(CloudDriveProvider.QUARK)?.credential)

            val status = phone.get("/api/status")
            assertTrue(status.contains("facat.json"))
            assertFalse(status.contains("__pus=hello_world_123"))

            val builtInRes = phone.post("/api/route/builtin", "{}")
            assertTrue(builtInRes.contains("\"ok\":true"))
            assertNull(routeStore.get().activeRoute())

            elapsed += java.util.concurrent.TimeUnit.MILLISECONDS.toNanos(pairing.lifetimeMs)
            assertEquals(403, phone.request("/api/cloud/delete", """{"provider":"quark"}""").first)
            assertNotNull(cloudStore.get(CloudDriveProvider.QUARK))
            val next = server.startPairing()
            val nextPhone = TvBoxPhoneFixture(next.url)
            server.closePairing(pairing)
            assertEquals(401, nextPhone.request("/api/status", token = phone.token).first)
            assertEquals(200, nextPhone.request("/api/status").first)
            server.closePairing(next)
            assertTrue(runCatching { nextPhone.get("/api/status") }.isFailure)
            assertEquals("pong", TvBoxPhoneFixture("http://127.0.0.1:$proxyPort/").get("/proxy?do=ping"))
        } finally {
            server.stop()
        }
    }

    @Test
    fun `PlaybackService defaults to built-in routes and replaces them when a custom TVBox route is active`() = runBlocking {
        val rules = SourceRules(
            version = 7,
            verifiedAt = "2026-12-02",
            maxDropRatio = 0.15,
            foreignBlockMaxSeconds = 60.0,
            sources = listOf(
                PlaySource(
                    key = "builtin1",
                    name = "内置一线",
                    api = "https://builtin.example.org/api",
                    enabled = true,
                    priority = 90,
                    adPaths = emptyList(),
                    fingerprints = emptyList(),
                )
            ),
        )
        val item = MediaItem(id = "db-999", title = "魔卡少女樱", type = MediaType.ANIME, year = 1998, genres = listOf("动画"), poster = "")
        var builtInCalls = 0
        var ruleLoads = 0
        var cdnOffline = false
        var customActive = false
        var builtInEnabled = true
        val site = TvBoxSite(key = "custom_pan", name = "自定义网盘站", type = 3, api = "csp_Custom", searchable = true)
        val resolver = object : CustomRouteResolver {
            override fun hasActiveRoute(): Boolean = customActive
            override fun usesBuiltInRoutes(): Boolean = builtInEnabled
            override fun configuredCloudProviders(): Set<CloudDriveProvider> = setOf(CloudDriveProvider.QUARK)
            override suspend fun loadActiveConfig(): TvBoxConfig = TvBoxConfig(sourceUrl = "https://custom.example/tvbox.json", sites = listOf(site))
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> = listOf(
                TvBoxVod(id = "v100", name = "魔卡少女樱", siteKey = site.key)
            )
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod = TvBoxVod(
                id = "v100",
                name = "魔卡少女樱",
                year = "1998",
                typeName = "动漫",
                playFrom = "夸克4K",
                playUrl = "第1集${'$'}quark://ep1#第2集${'$'}quark://ep2#第3集${'$'}quark://ep3",
                siteKey = site.key,
            )
            override fun play(site: TvBoxSite, flag: String, id: String): TvBoxPlayResult = TvBoxPlayResult(
                url = "https://cdn.custom.example/sakura-1.m3u8",
                headers = mapOf("Referer" to "https://custom.example/", "User-Agent" to "CustomTV/1.0"),
            )
        }
        val builtInFetcher = CatalogueFetcher { _, _ ->
            builtInCalls++
            """{"list":[{"vod_id":"b1","vod_name":"魔卡少女樱","vod_year":"1998","type_name":"动漫","vod_play_from":"m3u8","vod_play_url":"第1集${'$'}https://builtin.example.org/1.m3u8#第2集${'$'}https://builtin.example.org/2.m3u8"}]}"""
        }
        val playback = PlaybackService(
            loadDefaultRules = {
                ruleLoads++
                if (cdnOffline) throw DefaultSourcesUnavailable()
                rules
            },
            warmCache = WarmMediaCache(),
            catalogueFetcher = builtInFetcher,
            searchGraceMs = 20L,
            customRoutes = resolver,
        )

        // 1. Default (no active custom route): uses built-in source
        val builtInAvail = playback.availability(item)
        assertEquals(2, builtInAvail.episodes)
        assertEquals(listOf("builtin1"), playback.sources(item, 1).list.map { it.key })
        assertTrue(builtInCalls > 0)

        // 2. Enable custom TVBox route + invalidate caches: replaces built-in sources seamlessly
        val beforeCalls = builtInCalls
        val beforeLoads = ruleLoads
        customActive = true
        builtInEnabled = false
        playback.invalidateCaches()
        val customAvail = playback.availability(item)
        assertEquals(3, customAvail.episodes)
        assertEquals(listOf("tvbox:custom_pan"), playback.sources(item, 1).list.map { it.key })
        assertEquals(beforeCalls, builtInCalls) // built-in catalogue was NOT queried
        assertEquals(beforeLoads, ruleLoads)

        val resolved = playback.resolve(item, 1)
        assertEquals("https://cdn.custom.example/sakura-1.m3u8", resolved.url)
        assertEquals("hls", resolved.format)
        assertEquals("tvbox:custom_pan", resolved.sourceKey)
        assertEquals("https://custom.example/", resolved.headers["Referer"])
        assertFalse(resolved.builtIn)

        // 3. Switch back to built-in + invalidate caches: seamlessly falls back to built-in
        customActive = false
        builtInEnabled = true
        playback.invalidateCaches()
        assertEquals(2, playback.availability(item).episodes)
        assertEquals(listOf("builtin1"), playback.sources(item, 1).list.map { it.key })

        customActive = true
        playback.invalidateCaches()
        assertEquals(3, playback.availability(item, complete = true).episodes)
        assertEquals(setOf("builtin1", "tvbox:custom_pan"), playback.sources(item, 1, complete = true).list.map { it.key }.toSet())

        cdnOffline = true
        playback.invalidateCaches()
        assertEquals(listOf("tvbox:custom_pan"), playback.sources(item, 1, complete = true).list.map { it.key })
        assertFalse(playback.resolve(item, 1).builtIn)

        customActive = false
        builtInEnabled = false
        val callsBeforeDisable = builtInCalls
        playback.invalidateCaches()
        assertTrue(runCatching { playback.availability(item, complete = true) }.isFailure)
        assertEquals(callsBeforeDisable, builtInCalls)
    }

    @Test
    fun `mixed CMS routes preserve other TVBox parsers in either order`() = runBlocking {
        val cms = TvBoxSite(key = "cms", name = "CMS", type = 1, api = "https://cms.example.org/vod", vodOnly = true)
        val legacy = TvBoxSite(key = "legacy", name = "TVBox", type = 1, api = "https://tvbox.example.org/vod")
        val cmsConfig = TvBoxConfig(sourceUrl = cms.api, sites = listOf(cms), vodOnly = true)
        val legacyConfig = TvBoxConfig(sourceUrl = legacy.api, sites = listOf(legacy))
        val rules = SourceRules(7, "2026-12-02", 0.15, 60.0, emptyList())
        val item = MediaItem(id = "db-mixed", title = "混合线路", type = MediaType.MOVIE, year = 2023, genres = emptyList())
        for (configs in listOf(listOf(cmsConfig, legacyConfig), listOf(legacyConfig, cmsConfig))) {
            val config = configs.first().copy(sites = configs.flatMap { it.sites })
            val resolver = object : CustomRouteResolver {
                override fun hasActiveRoute() = true
                override suspend fun loadActiveConfig() = config
                override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(
                    TvBoxVod(id = "1", name = item.title, year = "2023", playFrom = "player", siteKey = site.key,
                        playUrl = if (site.vodOnly) "正片\$https://media.example.org/1.m3u8" else "正片\$https://video.example.org/watch/1")
                )
                override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
                override fun play(site: TvBoxSite, flag: String, id: String) = TvBoxPlayResult(url = "https://media.example.org/legacy.m3u8")
            }
            val playback = PlaybackService({ rules }, WarmMediaCache(), CatalogueFetcher { _, _ -> error("Unexpected built-in request") },
                searchGraceMs = 10L, customRoutes = resolver)
            assertEquals(setOf("tvbox:cms", "tvbox:legacy"), playback.sources(item, 1, complete = true).list.map { it.key }.toSet())
            assertEquals("https://media.example.org/legacy.m3u8", playback.resolve(item, 1, from = "tvbox:legacy").url)
        }
    }

    @Test
    fun `custom CMS keeps direct yun streams and rejects non-media addresses`() = runBlocking {
        val base = URI("https://cms.example.org/api.php/provide/vod/")
        val entries = "第1集\$https://media.example.org/1.m3u8#第2集\$/2.mp4#第3集\$https://video.example.org/watch/3"
        assertTrue(PlaybackMatchers.parseLines("yunm3u8", entries).isEmpty())
        val parsed = PlaybackMatchers.parseLines("yunm3u8", entries, base)
        assertEquals(listOf("https://media.example.org/1.m3u8", "https://cms.example.org/2.mp4"), parsed.single().episodes.map { it.url })
        val mediaHeaders = mapOf("referer" to "https://player.example.org/", "user-agent" to "PandaFixture")
        val site = TvBoxSite(key = "cms-yun", name = "CMS", type = 1, api = base.toString(), vodOnly = true,
            headers = mapOf("Referer" to mediaHeaders.getValue("referer"), "User-Agent" to mediaHeaders.getValue("user-agent")))
        val resolver = object : CustomRouteResolver {
            override fun hasActiveRoute() = true
            override suspend fun loadActiveConfig() = TvBoxConfig(sourceUrl = site.api, sites = listOf(site), vodOnly = true)
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean) = listOf(
                TvBoxVod(id = "1", name = "直链剧集", year = "2023", playFrom = "yunm3u8", playUrl = entries)
            )
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod? = null
            override fun play(site: TvBoxSite, flag: String, id: String): TvBoxPlayResult = error("CMS uses direct streams")
        }
        val rules = SourceRules(7, "2026-12-02", 0.15, 60.0, emptyList())
        val item = MediaItem(id = "db-cms-yun", title = "直链剧集", type = MediaType.TV, year = 2023, genres = emptyList())
        val cache = WarmMediaCache()
        val hlsUrl = "https://media.example.org/1.m3u8"
        val keyUrl = "https://media.example.org/key"
        val segmentUrl = "https://media.example.org/first.ts"
        val mp4Url = "https://cms.example.org/2.mp4"
        val media = object : MediaFetcher {
            override suspend fun text(url: String, headers: Map<String, String>): Pair<String, String> {
                assertEquals(hlsUrl, url)
                assertEquals(mediaHeaders, headers)
                return "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXTINF:10,\nfirst.ts\n#EXT-X-ENDLIST" to url
            }

            override suspend fun open(url: String, headers: Map<String, String>): PublicResponse {
                val bytes = when (url) {
                    mp4Url -> {
                        assertEquals(mediaHeaders + ("Range" to "bytes=0-16383"), headers)
                        byteArrayOf(0, 0, 0, 24) + "ftypisom".toByteArray() + ByteArray(12)
                    }
                    keyUrl, segmentUrl -> {
                        assertEquals(mediaHeaders, headers)
                        ByteArray(16)
                    }
                    else -> error("Unexpected media request $url")
                }
                val type = if (url == mp4Url) "video/mp4" else "application/octet-stream"
                return PublicResponse(200, url, type, bytes.size.toLong(), null, null, bytes.inputStream(),
                    URL(url).openConnection() as HttpURLConnection)
            }
        }
        val playback = PlaybackService({ rules }, cache, CatalogueFetcher { _, _ -> error("Unexpected built-in request") },
            searchGraceMs = 10L, mediaFetcher = media, customRoutes = resolver)
        assertEquals(2, playback.availability(item, complete = true).episodes)
        val source = "tvbox:cms-yun"
        assertEquals(listOf(source), playback.sources(item, 1).list.map { it.key })
        val hls = playback.resolve(item, 1, from = source)
        assertTrue(hls.publicMedia)
        assertEquals(mediaHeaders, hls.headers)
        assertNotNull(cache.getWarmed(hlsUrl, scope = PublicMediaScope(source, mediaHeaders, hlsUrl)))
        assertNotNull(cache.getWarmed(keyUrl, scope = PublicMediaScope(source, mediaHeaders, hlsUrl)))
        assertNull(cache.getWarmed(hlsUrl))
        assertNull(cache.getWarmed(keyUrl, scope = PublicMediaScope(source, emptyMap(), hlsUrl)))
        val mp4 = playback.resolve(item, 2, from = source)
        assertTrue(mp4.publicMedia)
        assertEquals(mp4Url, mp4.url)
        assertEquals(mediaHeaders, mp4.headers)
    }

    @Test
    fun `extracts episode numbers from cloud drive filenames and prioritizes logged-in Quark lines`() = runBlocking {
        assertEquals(1, PlaybackMatchers.extractTvBoxEpisodeNumber("庆余年.Qing.Yu.Nian.2019.S01E01.4K.2160P.WEB-DL.H265.AAC-DHTCLUB.mp4[1.45GB]"))
        assertEquals(12, PlaybackMatchers.extractTvBoxEpisodeNumber("庆余年 第12集 4K.mkv[2.1GB]"))
        assertEquals(7, PlaybackMatchers.extractTvBoxEpisodeNumber("S01.EP07.2160p.mp4"))
        assertEquals(3, PlaybackMatchers.extractTvBoxEpisodeNumber("庆余年_03.mp4"))
        assertEquals(1, PlaybackMatchers.extractTvBoxEpisodeNumber("[1.0GB]01~4K.mp4【剧集】"))
        assertEquals(2, PlaybackMatchers.extractTvBoxEpisodeNumber("[1.9GB]02-4K.高码率.mkv【剧集】"))
        assertEquals(3, PlaybackMatchers.extractTvBoxEpisodeNumber("[2.7GB]03_4K.mp4【剧集】"))
        assertEquals(4, PlaybackMatchers.extractTvBoxEpisodeNumber("[2.6GB]04 4K 60FPS.iso【剧集】"))
        assertNull(PlaybackMatchers.extractTvBoxEpisodeNumber("[48MB]片头.mp4【剧集】"))
        assertNull(PlaybackMatchers.extractTvBoxEpisodeNumber("2019.2160P.HDR.mp4"))

        val sep = "$$$"
        val lines = PlaybackMatchers.parseTvBoxLines(
            siteKey = "csp_Duopan",
            playFrom = "UC4K${sep}夸克4K${sep}阿里4K",
            playUrl = "S01E01.mp4[1GB]${'$'}uc1#S01E02.mp4[1GB]${'$'}uc2${sep}" +
                "庆余年.2019.S01E01.4K.mp4[1.4GB]${'$'}qk1#庆余年.2019.S01E02.4K.mp4[1.4GB]${'$'}qk2${sep}" +
                "S01E01.mp4${'$'}ali1#S01E02.mp4${'$'}ali2",
            loggedInDrives = setOf(CloudDriveProvider.QUARK),
        )
        assertEquals("夸克4K", lines.first().name)
        assertEquals(listOf(1, 2), lines.first().episodes.map { it.number })

        val rules = SourceRules(7, "2026-12-02", 0.15, 60.0, emptyList())
        val item = MediaItem(id = "db-qyn", title = "庆余年", type = MediaType.TV, year = 2019, genres = listOf("剧情"), poster = "")
        val ucSite = TvBoxSite(key = "csp_FeiMaoUC", name = "闪电优汐", type = 3, api = "csp_FeiMaoUC", searchable = true)
        val duoSite = TvBoxSite(key = "csp_Duopan", name = "多多盘", type = 3, api = "csp_Duopan", searchable = true)
        val resolver = object : CustomRouteResolver {
            override fun hasActiveRoute(): Boolean = true
            override fun configuredCloudProviders(): Set<CloudDriveProvider> = setOf(CloudDriveProvider.QUARK)
            override suspend fun loadActiveConfig(): TvBoxConfig = TvBoxConfig(
                sourceUrl = "https://6296.kstore.vip/facat.json",
                sites = listOf(ucSite, duoSite),
            )
            override fun search(site: TvBoxSite, keyword: String, quick: Boolean): List<TvBoxVod> =
                listOf(TvBoxVod(id = "${site.key}-1", name = "庆余年", siteKey = site.key))
            override fun detail(site: TvBoxSite, vodId: String): TvBoxVod = when (site.key) {
                "csp_FeiMaoUC" -> TvBoxVod(
                    id = vodId,
                    name = "庆余年",
                    playFrom = "优汐原画",
                    playUrl = "庆余年.2019.S01E01.4K.mp4[1.4GB]${'$'}uc_ep1#庆余年.2019.S01E02.4K.mp4[1.4GB]${'$'}uc_ep2",
                    siteKey = site.key,
                )
                else -> TvBoxVod(
                    id = vodId,
                    name = "庆余年",
                    playFrom = "UC4K${sep}夸克4K",
                    playUrl = "S01E01.mp4${'$'}uc_dup1#S01E02.mp4${'$'}uc_dup2${sep}庆余年.2019.S01E01.4K.mp4[1.4GB]${'$'}quark_ep1#庆余年.2019.S01E02.4K.mp4[1.4GB]${'$'}quark_ep2",
                    siteKey = site.key,
                )
            }
            override fun play(site: TvBoxSite, flag: String, id: String): TvBoxPlayResult = when (id) {
                "quark_ep1" -> TvBoxPlayResult(url = "http://127.0.0.1:9978/proxy?do=quark&id=1", headers = mapOf("User-Agent" to "Quark/1.0"))
                else -> TvBoxPlayResult(url = "")
            }
        }
        val playback = PlaybackService(
            loadDefaultRules = { rules },
            warmCache = WarmMediaCache(),
            catalogueFetcher = CatalogueFetcher { _, _ -> "{}" },
            searchGraceMs = 20L,
            customRoutes = resolver,
        )
        val resolved = playback.resolve(item, 1)
        assertEquals("http://127.0.0.1:9978/proxy?do=quark&id=1", resolved.url)
        assertEquals("tvbox:csp_Duopan", resolved.sourceKey)
    }


    @Test
    fun `independent route switches persist and migrate the previous active route`() {
        val file = File(tempFolder.root, "switches.json")
        file.writeText("""{"activeRouteId":"old","routes":[{"id":"old","name":"旧线路","url":"https://example.org/old"},{"id":"other","url":"https://example.org/other"}]}""")
        val store = TvBoxStore(file)
        assertFalse(store.get().builtInEnabled)
        assertEquals(listOf("old"), store.get().enabledRoutes().map { it.id })
        store.setEnabled(null, true)
        store.setEnabled("other", true)
        assertEquals(2, store.get().enabledRoutes().size)
        store.setEnabled("old", false)
        val reopened = TvBoxStore(file)
        assertTrue(reopened.get().builtInEnabled)
        assertEquals(listOf("other"), reopened.get().enabledRoutes().map { it.id })
        reopened.setEnabled("other", false)
        reopened.setEnabled(null, false)
        assertTrue(TvBoxStore(file).get().enabledRoutes().isEmpty())
        assertFalse(TvBoxStore(file).get().builtInEnabled)
    }

    @Test
    fun `editing a route preserves identity and switches without duplicating it`() {
        val store = TvBoxStore(File(tempFolder.root, "edit-routes.json"))
        val first = store.upsertRoute("A", "https://example.org/a", activate = false)
        val second = store.upsertRoute("B", "https://example.org/b")
        store.setEnabled(first.id, true)
        store.upsertRoute("A 新", "https://example.org/new", routeId = first.id, activate = false)
        assertEquals(2, store.get().routes.size)
        assertEquals(setOf(first.id, second.id), store.get().enabledRoutes().map { it.id }.toSet())
        val before = store.get()
        assertTrue(runCatching { store.upsertRoute("重复", second.url, routeId = first.id) }.isFailure)
        assertEquals(before, store.get())
        store.setEnabled(first.id, false)
        store.upsertRoute("A 重命名", "https://example.org/new", routeId = first.id, activate = false)
        assertFalse(store.get().routes.first { it.id == first.id }.enabled)
    }

    private fun drpyResource(name: String): String {
        return listOf(
            File("../../resources/drpy/$name"),
            File("../resources/drpy/$name"),
            File("resources/drpy/$name"),
        ).firstOrNull { it.isFile }?.readText(Charsets.UTF_8) ?: error("Missing DRPY test resource: $name")
    }

    @Test
    fun `parseDrpy accepts single and multi site javascript rules`() {
        val singleRoot = """
            {
              "key": "solo",
              "name": "单站规则",
              "type": 3,
              "api": "assets://panda/drpy.js",
              "searchable": 1,
              "ext": {"script": "var rule = { title: '单站规则' };"}
            }
        """.trimIndent()
        val single = TvBoxConfigParser.parseDrpy(singleRoot)
        assertEquals("drpy://local", single.sourceUrl)
        assertEquals(1, single.sites.size)
        val singleSite = single.sites.single()
        assertEquals("solo", singleSite.key)
        assertEquals("单站规则", singleSite.name)
        assertEquals(3, singleSite.type)
        assertEquals(BUNDLED_DRPY_JS_API, singleSite.api)
        assertTrue(singleSite.isJavaScript())
        assertFalse(singleSite.isUnsupportedScriptSite())
        assertTrue(singleSite.ext.contains("var rule"))

        val multi = """
            {
              // 用户自编多站
              "name": "多站规则",
              "flags": ["flag-a", "flag-b"],
              "sites": [
                {"key": "bundled", "name": "内置适配器", "type": "3", "api": "assets://panda/drpy.js", "ext": "{\"script\":\"var rule = {};\"}", "header": {"User-Agent": "Panda", "Proxy-Authorization": "drop", "X-Test": "ok"}},
                {"key": "external", "name": "外部脚本", "type": 3, "api": "https://rules.example.org/panda.mjs?rev=2#hash", "searchable": 0, "ext": {"token": "abc"}},
              ],
            }
        """.trimIndent()
        val document = TvBoxConfigParser.parseDrpyDocument(multi)
        val config = document.config
        assertEquals("多站规则", document.name)
        assertEquals(listOf("flag-a", "flag-b"), config.flags)
        assertEquals(listOf("bundled", "external"), config.sites.map { it.key })
        val bundled = config.sites[0]
        assertTrue(bundled.isJavaScript())
        assertTrue(bundled.ext.contains("var rule"))
        assertEquals(mapOf("user-agent" to "Panda", "x-test" to "ok"), bundled.headers)
        val external = config.sites[1]
        assertEquals("https://rules.example.org/panda.mjs?rev=2", external.api)
        assertTrue(external.isJavaScript())
        assertFalse(external.searchable)
        assertEquals("{\"token\":\"abc\"}", external.ext)

        val reloaded = (TvBoxConfigParser.parseJsonText(document.canonicalJson, "") as ParsedTvBoxPayload.SingleConfig).config
        assertEquals(listOf("bundled", "external"), reloaded.sites.map { it.key })
        assertTrue(reloaded.sites.all { it.isJavaScript() })
        assertEquals(BUNDLED_DRPY_JS_API, reloaded.sites[0].api)
        assertEquals("https://rules.example.org/panda.mjs?rev=2", reloaded.sites[1].api)
        assertTrue(reloaded.sites[0].ext.contains("var rule"))
        assertEquals(listOf("flag-a", "flag-b"), reloaded.flags)
    }

    @Test
    fun `parseDrpy reads official ikanpp config for the bundled JS runtime`() {
        val raw = drpyResource("ikanpp-official.json")
        val config = TvBoxConfigParser.parseDrpy(raw)
        val site = config.sites.single()
        assertEquals("drpy://local", config.sourceUrl)
        assertEquals("ikanpp-official", site.key)
        assertEquals("爱看（官方）", site.name)
        assertEquals(3, site.type)
        assertEquals(BUNDLED_DRPY_JS_API, site.api)
        assertTrue(site.isJavaScript())
        assertFalse(site.isUnsupportedScriptSite())
        assertTrue(site.ext.contains("var rule"))
        assertTrue(site.ext.contains("ikanList"))
        assertTrue(site.ext.contains("ikanPlay"))

        val document = TvBoxConfigParser.parseDrpyDocument(raw)
        assertEquals("爱看", document.name)
        val canonical = Json.parseObject(document.canonicalJson)
        val canonicalSite = Json.row(Json.list(canonical["sites"]).single())
        assertEquals(BUNDLED_DRPY_JS_API, Json.text(canonicalSite["api"]))
        assertEquals(3, (canonicalSite["type"] as Number).toInt())
        assertTrue(Json.row(canonicalSite["ext"])["script"] is String)
    }

    @Test
    fun `DRPY upload preserves the complete changzhang example for the TV runtime`() {
        val document = TvBoxConfigParser.parseDrpyDocument(drpyResource("changzhang.json"))
        val site = TvBoxConfigParser.parseDrpy(document.canonicalJson).sites.single()
        assertEquals("厂长资源", document.name)
        assertEquals("changzhang", site.key)
        assertTrue(site.isJavaScript() && site.searchable && site.quickSearch)
        assertEquals(drpyResource("changzhang.js").replace("\r\n", "\n"), Json.parseObject(site.ext)["script"])
    }

    @Test
    fun `raw JS examples load as one playable TVBox site after storage`() {
        for ((file, name) in listOf("ikanpp.js" to "爱看（官方）", "changzhang.js" to "厂长资源")) {
            val script = drpyResource(file)
            val document = TvBoxConfigParser.parseDrpyScript(script, "我的线路")
            val config = (TvBoxConfigParser.parseJsonText(document.canonicalJson, "") as ParsedTvBoxPayload.SingleConfig).config
            val site = config.sites.single()
            assertEquals(name, site.name)
            assertEquals(BUNDLED_DRPY_JS_API, site.api)
            assertTrue(site.searchable && site.quickSearch && site.isJavaScript())
            assertEquals(script, Json.parseObject(site.ext)["script"])
        }
    }

    @Test
    fun `parseDrpy rejects jar cms arbitrary assets and unsafe script urls`() {
        val rejected = listOf(
            "[]",
            """{"sites":[]}""",
            """{"spider":"","sites":[{"key":"a","type":3,"api":"assets://panda/drpy.js","ext":{"script":"var rule={};"}}]}""",
            """{"jar":"a.jar","sites":[{"key":"a","type":3,"api":"assets://panda/drpy.js","ext":{"script":"var rule={};"}}]}""",
            """{"sites":[{"key":"cms","type":1,"api":"https://example.org/api.php/provide/vod/"}]}""",
            """{"sites":[{"key":"jar","type":3,"api":"csp_Evil","ext":{"script":"var rule={};"}}]}""",
            """{"sites":[{"key":"jar","type":3,"api":"assets://panda/drpy.js","jar":"https://evil.example.org/a.jar","ext":{"script":"var rule={};"}}]}""",
            """{"sites":[{"key":"asset","type":3,"api":"assets://panda/other.js","ext":{"script":"var rule={};"}}]}""",
            """{"sites":[{"key":"query","type":3,"api":"assets://panda/drpy.js?x=1","ext":{"script":"var rule={};"}}]}""",
            """{"sites":[{"key":"missing","type":3,"api":"assets://panda/drpy.js"}]}""",
            """{"sites":[{"key":"blank","type":3,"api":"assets://panda/drpy.js","ext":{"script":"   "}}]}""",
            """{"sites":[{"key":"relative","type":3,"api":"./rule.js"}]}""",
            """{"sites":[{"key":"file","type":3,"api":"file:///sdcard/rule.js"}]}""",
            """{"sites":[{"key":"local","type":3,"api":"https://127.0.0.1/rule.js"}]}""",
            """{"sites":[{"key":"lan","type":3,"api":"http://192.168.1.8/rule.js"}]}""",
            """{"sites":[{"key":"host","type":3,"api":"http://localhost/rule.js"}]}""",
            """{"sites":[{"key":"port","type":3,"api":"https://rules.example.org:23/rule.js"}]}""",
            """{"sites":[{"key":"auth","type":3,"api":"https://user:secret@rules.example.org/rule.js"}]}""",
            """{"sites":[{"key":"notjs","type":3,"api":"https://rules.example.org/api.json"}]}""",
            """{"sites":[{"key":"dup","type":3,"api":"https://rules.example.org/a.js"},{"key":"dup","type":3,"api":"https://rules.example.org/b.js"}]}""",
        )
        for (raw in rejected) {
            val error = runCatching { TvBoxConfigParser.parseDrpy(raw) }.exceptionOrNull()
            assertTrue("Expected rejection for $raw", error is IllegalArgumentException)
        }
        val tooMany = Json.stringify(mapOf("sites" to (0..256).map { index ->
            mapOf("key" to "s$index", "type" to 3, "api" to "https://rules.example.org/$index.js")
        }))
        assertTrue(runCatching { TvBoxConfigParser.parseDrpy(tooMany) }.isFailure)
        val oversize = "{\"sites\":[{\"key\":\"big\",\"type\":3,\"api\":\"assets://panda/drpy.js\",\"ext\":{\"script\":\"" + "a".repeat(2 * 1024 * 1024) + "\"}}]}"
        val oversizeError = runCatching { TvBoxConfigParser.parseDrpy(oversize) }.exceptionOrNull()
        assertTrue(oversizeError is IllegalArgumentException)
        assertTrue(oversizeError?.message.orEmpty().contains("2 MB"))
    }

    @Test
    fun `javascript site classification only allows bundled asset or public js urls`() {
        fun site(type: Int, api: String) = TvBoxSite("s", "s", type, api)
        assertTrue(site(3, "assets://panda/drpy.js").isJavaScript())
        assertFalse(site(1, "assets://panda/drpy.js").isJavaScript())
        for (api in listOf(
            "assets://panda/other.js",
            "assets://panda/drpy.js?x=1",
            "https://127.0.0.1/rule.js",
            "https://localhost/rule.js",
            "http://192.168.1.2/rule.js",
            "file:///sdcard/rule.js",
            "https://rules.example.org:23/rule.js",
        )) {
            val candidate = site(3, api)
            assertFalse(api, candidate.isJavaScript())
            assertTrue(api, candidate.isUnsupportedScriptSite())
        }
        assertTrue(site(3, "https://rules.example.org/rule.js").isJavaScript())
        assertTrue(site(3, "https://rules.example.org/rule.mjs?token=1").isJavaScript())
        assertTrue(site(3, "http://rules.example.org/rule.js").isJavaScript())
        assertFalse(site(3, "csp_Spider").isJavaScript())
        assertFalse(site(3, "csp_Spider").isUnsupportedScriptSite())
        assertFalse(site(3, "https://rules.example.org/api").isJavaScript())
        assertFalse(site(3, "https://rules.example.org/api").isUnsupportedScriptSite())
    }
}
