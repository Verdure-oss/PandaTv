package app.panda.tv.tvbox

import app.panda.tv.model.Json
import app.panda.tv.storage.writeAtomic
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.Locale
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The phone console and temporary cloud pairing use LAN listeners. The player proxy uses loopback.
 */
class TvBoxLanServer(
    private val tvBoxStore: TvBoxStore,
    private val cloudStore: CloudDriveStore,
    private val liveStore: LiveSourceStore? = null,
    private val onPushRoute: (name: String, url: String, rawJson: String?) -> TvBoxImportResult,
    private val onPushLive: (name: String, url: String, rawJson: String?) -> LiveSourceEntry = { _, _, _ ->
        throw IllegalStateException("直播源导入未配置")
    },
    private val onActivateRoute: (routeId: String, subRouteUrl: String?) -> Unit = { _, _ -> },
    private val onUseBuiltIn: () -> Unit = {},
    private val onSetRouteEnabled: (String?, Boolean) -> Unit = { id, enabled -> tvBoxStore.setEnabled(id, enabled) },
    private val onPromoteRoute: (String?) -> Unit = { id -> tvBoxStore.promoteRoute(id) },
    private val pendingPluginCount: (TvBoxRouteEntry) -> Int = { 0 },
    private val onDeleteRoute: (routeId: String) -> Unit = {},
    private val onActivateLive: (sourceId: String) -> Unit = {},
    private val onDeleteLive: (sourceId: String) -> Unit = {},
    private val onCloudSaved: (provider: CloudDriveProvider, credential: String, userName: String) -> Unit = { _, _, _ -> },
    private val onCloudDeleted: (provider: CloudDriveProvider) -> Unit = {},
    private val onSearchPushed: (query: String) -> Unit = {},
    private val onSaveRoute: (String?, String, String, String?) -> TvBoxImportResult = { id, name, url, raw ->
        require(id == null) { "暂不支持编辑" }
        onPushRoute(name, url, raw)
    },
    private val onBuiltInSources: () -> List<String> = { emptyList() },
    private val onRouteDetail: (String) -> Map<String, Any?> = { emptyMap() },
    private val onRefreshRoute: (String) -> String? = { null },
    private val onSelectChild: (String, String) -> String? = { id, url -> onActivateRoute(id, url); null },
    private val onSaveLive: (String?, String, String, String?) -> LiveSourceEntry = { id, name, url, raw ->
        require(id == null) { "暂不支持编辑" }
        onPushLive(name, url, raw)
    },
    private val onRefreshLive: (String) -> Unit = {},
    private val onPluginAction: (String, SpiderJarSpec, String, String?, Boolean, String?) -> Map<String, Any?> = { _, _, _, _, _, _ -> emptyMap() },
    private val onProxyRequest: (Map<String, String>) -> Array<Any>? = { null },
    private val lanAddress: () -> String? = { discoverLanIpv4() },
    private val elapsedNanos: () -> Long = System::nanoTime,
    private val managementKeyFile: File? = null,
    private val managementPort: Int = MANAGEMENT_PORT,
    private val onSpiderRequest: (String, Map<String, Any?>) -> Map<String, Any?> = { _, _ -> error("TVBox 插件服务不可用") },
    private val onSpiderMedia: (String, String?) -> Array<Any>? = { _, _ -> null },
) {
    private enum class Service { PROXY, MANAGEMENT, PAIRING }

    private class Listener(val socket: ServerSocket, workers: Int) {
        val clients = ConcurrentHashMap<Socket, Unit>()
        val pool = Executors.newFixedThreadPool(workers) { runnable ->
            Thread(runnable, "PandaTvHttpWorker").apply { isDaemon = true }
        }

        fun close() {
            runCatching { socket.close() }
            for (client in clients.keys) runCatching { client.close() }
            pool.shutdownNow()
        }
    }

    class Pairing internal constructor(val url: String, val lifetimeMs: Long)

    class ManagementAccess internal constructor(val address: String, val pairingUrl: String)

    private data class PhoneSession(
        val listener: Listener,
        val token: String,
        val pairing: Pairing? = null,
        val expiresAt: Long? = null,
    ) {
        val host get() = "${listener.socket.inetAddress.hostAddress}:${listener.socket.localPort}"

        val managementAccess by lazy { ManagementAccess("http://$host/", "http://$host/#pair=$token") }
    }

    private val expiration = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "PandaTvPairingExpiry").apply { isDaemon = true }
    }
    private var expirationTask: java.util.concurrent.ScheduledFuture<*>? = null
    private var proxy: Listener? = null
    @Volatile private var management: PhoneSession? = null
    @Volatile private var paired: PhoneSession? = null

    @Synchronized
    fun startProxy(preferredPort: Int = 9978): Int {
        proxy?.let { return it.socket.localPort }
        val created = Listener(bind(InetAddress.getByName("127.0.0.1"), preferredPort), 8)
        proxy = created
        accept(created, Service.PROXY)
        return created.socket.localPort
    }

    @Synchronized
    fun startManagement(): ManagementAccess? {
        val ip = lanAddress()
        val current = management
        if (current != null && current.listener.socket.inetAddress.hostAddress == ip) {
            return current.managementAccess
        }
        management = null
        current?.listener?.close()
        if (ip == null) return null

        val keyFile = requireNotNull(managementKeyFile)
        val token = keyFile.takeIf { it.isFile }?.readText(Charsets.US_ASCII)?.trim()
            ?.takeIf { it.length == 36 && runCatching { UUID.fromString(it).toString() == it }.getOrDefault(false) }
            ?: newManagementKey()
        val listener = Listener(listen(InetAddress.getByName(ip), managementPort), 6)
        val session = PhoneSession(listener, token)
        management = session
        accept(listener, Service.MANAGEMENT)
        return session.managementAccess
    }

    @Synchronized
    fun resetManagementPairing(): ManagementAccess? {
        val token = newManagementKey()
        management = management?.copy(token = token)
        return startManagement()
    }

    private fun newManagementKey(): String {
        val token = UUID.randomUUID().toString()
        writeAtomic(requireNotNull(managementKeyFile), token.toByteArray(Charsets.US_ASCII))
        return token
    }

    @Synchronized
    fun startPairing(provider: CloudDriveProvider? = null): Pairing {
        paired?.pairing?.let(::closePairing)
        val ip = lanAddress() ?: throw IllegalStateException("电视尚未连接到局域网")
        val listener = Listener(bind(InetAddress.getByName(ip), 0), 6)
        val token = UUID.randomUUID().toString()
        val fragment = if (provider == null) "" else "&cloud=${provider.id}"
        val pairing = Pairing("http://$ip:${listener.socket.localPort}/#pair=$token$fragment", PAIRING_MS)
        paired = PhoneSession(listener, token, pairing, elapsedNanos() + TimeUnit.MILLISECONDS.toNanos(PAIRING_MS))
        accept(listener, Service.PAIRING)
        expirationTask = expiration.schedule({ closePairing(pairing) }, PAIRING_MS, TimeUnit.MILLISECONDS)
        return pairing
    }

    @Synchronized
    fun closePairing(pairing: Pairing) {
        val session = paired ?: return
        if (session.pairing !== pairing) return
        paired = null
        expirationTask?.cancel(false)
        expirationTask = null
        session.listener.close()
    }

    @Synchronized
    fun stopManagement() {
        val current = management
        management = null
        current?.listener?.close()
    }

    @Synchronized
    fun stop() {
        paired?.pairing?.let(::closePairing)
        stopManagement()
        proxy?.close()
        proxy = null
    }

    private fun listen(address: InetAddress, port: Int): ServerSocket = ServerSocket().apply {
        try {
            reuseAddress = true
            bind(InetSocketAddress(address, port))
        } catch (error: Exception) {
            close()
            throw error
        }
    }

    private fun bind(address: InetAddress, preferredPort: Int): ServerSocket {
        if (preferredPort > 0) {
            try { return listen(address, preferredPort) } catch (_: java.net.BindException) {
                // The player receives the actual proxy port when the standard port is occupied.
            }
        }
        return listen(address, 0)
    }

    private fun accept(listener: Listener, service: Service) {
        Thread({
            while (!listener.socket.isClosed) {
                val client = try { listener.socket.accept() } catch (_: java.io.IOException) { break }
                if (listener.clients.size >= MAX_CLIENTS || listener.socket.isClosed) {
                    runCatching { client.close() }
                    continue
                }
                listener.clients[client] = Unit
                try {
                    listener.pool.execute {
                        try {
                            if (!listener.socket.isClosed) handleClient(client, listener, service)
                        } catch (_: Exception) {
                            // A phone or player may disconnect before completing a request.
                        } finally {
                            listener.clients.remove(client)
                            runCatching { client.close() }
                        }
                    }
                } catch (_: java.util.concurrent.RejectedExecutionException) {
                    listener.clients.remove(client)
                    runCatching { client.close() }
                }
            }
        }, "PandaTvHttpListener").apply { isDaemon = true; start() }
    }

    private fun handleClient(socket: Socket, listener: Listener, service: Service) {
        socket.use { s ->
            s.soTimeout = 15_000
            val input = BufferedInputStream(s.getInputStream())
            val output = s.getOutputStream()
            val req = readRequest(input) ?: return
            try {
                if (service == Service.PROXY) {
                    val port = listener.socket.localPort
                    val localHost = req.headers["host"] in setOf("127.0.0.1:$port", "localhost:$port")
                    if (req.path != "/proxy" || !localHost || req.headers.containsKey("origin") ||
                        req.headers["sec-fetch-site"] == "cross-site" || req.method !in setOf("GET", "HEAD", "POST")) {
                        writeResponse(output, 404, "text/plain", ByteArray(0), responseHeaders)
                        return
                    }
                    dispatchProxy(req, output)
                    return
                }
                val session = if (service == Service.MANAGEMENT) management else paired
                if (session == null || session.listener !== listener ||
                    session.expiresAt?.let { elapsedNanos() - it >= 0 } == true ||
                    req.headers["host"] != session.host || (req.headers["origin"]?.let { it != "http://${session.host}" } == true)) {
                    writeJson(output, 403, mapOf("ok" to false, "error" to "配对已失效，请重新扫码"))
                    return
                }
                val mediaRequest = req.method == "GET" && Regex("/api/spider/media/[a-f0-9-]{36}").matches(req.path)
                if (req.path.startsWith("/api/") && !mediaRequest && !MessageDigest.isEqual(
                        session.token.toByteArray(Charsets.US_ASCII),
                        req.headers["x-panda-pairing"].orEmpty().toByteArray(Charsets.US_ASCII),
                    )) {
                    writeJson(output, 401, mapOf("ok" to false, "error" to "请扫描电视上的配对二维码"))
                    return
                }
                dispatch(req, output, rememberPairing = service == Service.MANAGEMENT)
            } catch (e: Exception) {
                writeJson(output, 400, linkedMapOf("ok" to false, "error" to (e.message ?: "请求处理失败")))
            }
        }
    }

    private fun dispatch(req: HttpReq, out: OutputStream, rememberPairing: Boolean) {
        when {
            req.path.startsWith("/api/spider/media/") && req.method == "GET" -> {
                val reply = onSpiderMedia(req.path.removePrefix("/api/spider/media/"), req.headers["range"]) ?: error("TVBox 播放地址已过期")
                val input = reply.getOrNull(2) as? InputStream ?: error("TVBox 媒体为空")
                val headers = (reply.getOrNull(3) as? Map<*, *>)?.mapNotNull { (key, value) ->
                    val name = key?.toString().orEmpty()
                    val text = value?.toString().orEmpty()
                    if (headerName.matches(name) && name.lowercase(Locale.ROOT) !in proxyHopHeaders && '\r' !in text && '\n' !in text) name to text else null
                }?.toMap().orEmpty()
                streamResponse(out, (reply[0] as? Number)?.toInt() ?: 200, reply[1].toString(), input, responseHeaders + headers)
            }
            req.path.startsWith("/api/spider/") && req.method == "POST" -> {
                val result = onSpiderRequest(req.path.removePrefix("/api/spider/"), Json.parseObject(req.body.toString(Charsets.UTF_8)))
                writeJson(out, 200, result + ("ok" to true))
            }
            (req.path == "/" || req.path == "/index.html") && req.method == "GET" -> {
                writeResponse(out, 200, "text/html; charset=utf-8", WEB_CONSOLE_HTML.toByteArray(Charsets.UTF_8), consoleHeaders)
            }
            req.path == "/api/status" && req.method == "GET" -> {
                val tvState = tvBoxStore.get()
                val clouds = cloudStore.all()
                val body = linkedMapOf<String, Any?>(
                    "ok" to true,
                    "rememberPairing" to rememberPairing,
                    "activeRouteId" to tvState.activeRouteId,
                    "drpyEnabled" to tvState.drpyEnabled,
                    "builtInEnabled" to tvState.builtInEnabled,
                    "enabledRouteOrder" to tvState.enabledRouteOrder,
                    "routes" to tvState.routes.map { r ->
                        linkedMapOf<String, Any?>(
                            "id" to r.id,
                            "name" to r.name,
                            "url" to r.url,
                            "isMultiRepo" to r.isMultiRepo,
                            "enabled" to r.enabled,
                            "activeSubRouteUrl" to r.activeSubRouteUrl,
                            "siteCount" to r.siteCount,
                            "pendingPlugins" to runCatching { pendingPluginCount(r) }.getOrDefault(0),
                            "subRoutes" to r.subRoutes.map { sr -> linkedMapOf("name" to sr.name, "url" to sr.url) },
                        )
                    },
                    "clouds" to CloudDriveProvider.values().map { p ->
                        val acc = clouds[p]
                        linkedMapOf<String, Any?>(
                            "id" to p.id,
                            "name" to p.displayName,
                            "kind" to p.credentialKind,
                            "loggedIn" to (acc != null),
                            "userName" to (acc?.userName.orEmpty()),
                            "masked" to (acc?.maskedCredential().orEmpty()),
                        )
                    },
                    "liveSources" to (liveStore?.get()?.sources ?: emptyList()).map { source ->
                        linkedMapOf<String, Any?>(
                            "id" to source.id,
                            "name" to source.name,
                            "url" to source.url,
                            "channelCount" to source.channelCount,
                            "builtIn" to (source.id == CctvChannels.ID),
                            "groupCount" to source.groupCount,
                            "enabled" to source.enabled,
                        )
                    },
                    "activeLiveSourceId" to liveStore?.get()?.activeSourceId,
                )
                writeJson(out, 200, body)
            }
            req.path == "/api/route/default-sources" && req.method == "GET" -> {
                writeJson(out, 200, mapOf("ok" to true, "sources" to onBuiltInSources()))
            }
            req.path == "/api/route/detail" && req.method == "GET" -> {
                val id = req.query["id"].orEmpty()
                if (id == BUILTIN_DRPY_ID) {
                    val state = tvBoxStore.get()
                    val info = linkedMapOf<String, Any?>(
                        "id" to BUILTIN_DRPY_ID,
                        "name" to "内置 DRPY 线路",
                        "enabled" to state.drpyEnabled,
                        "builtIn" to true,
                    )
                    info.putAll(onRouteDetail(BUILTIN_DRPY_ID))
                    writeJson(out, 200, mapOf("ok" to true, "detail" to info))
                    return
                }
                val route = tvBoxStore.get().routes.firstOrNull { it.id == id } ?: error("线路已删除")
                val info = linkedMapOf<String, Any?>("id" to route.id, "name" to route.name, "url" to route.url,
                    "rawJson" to route.rawJson.takeIf { route.url.isBlank() }, "enabled" to route.enabled,
                    "activeSubRouteUrl" to route.activeSubRouteUrl,
                    "subRoutes" to route.subRoutes.map { mapOf("name" to it.name, "url" to it.url) })
                info.putAll(onRouteDetail(id))
                writeJson(out, 200, mapOf("ok" to true, "detail" to info))
            }
            req.path == "/api/live/detail" && req.method == "GET" -> {
                val source = liveStore?.get()?.sources?.firstOrNull { it.id == req.query["id"] } ?: error("直播源已删除")
                writeJson(out, 200, mapOf("ok" to true, "detail" to mapOf("id" to source.id, "name" to source.name,
                    "url" to source.url, "rawJson" to source.rawText, "enabled" to source.enabled,
                    "channelCount" to source.channelCount, "groupCount" to source.groupCount)))
            }
            req.path == "/api/route/save" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val result = onSaveRoute(Json.text(body["id"]), Json.text(body["name"]).orEmpty(),
                    Json.text(body["url"]).orEmpty(), Json.text(body["rawJson"])?.takeIf { it.isNotBlank() })
                writeJson(out, 200, mapOf("ok" to true, "id" to result.route?.id, "liveId" to result.liveSource?.id, "warning" to result.warning))
            }
            req.path == "/api/drpy/save" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val requestedName = Json.text(body["name"]).orEmpty().take(80)
                val document = if ("script" in body) {
                    TvBoxConfigParser.parseDrpyScript(body["script"] as? String ?: error("请提供 DRPY 脚本"), requestedName)
                } else {
                    // Older paired pages send an already packaged document.
                    val raw = Json.text(body["rawJson"]) ?: Json.text(body["raw"]) ?: Json.text(body["content"])
                        ?: error("请提供 DRPY 脚本")
                    TvBoxConfigParser.parseDrpyDocument(raw)
                }
                val name = requestedName.ifEmpty { document.name }.ifEmpty {
                    document.config.sites.firstOrNull()?.name.orEmpty()
                }.ifEmpty { "DRPY 线路" }
                val result = onSaveRoute(Json.text(body["id"]), name, "", document.canonicalJson)
                val saved = requireNotNull(result.route) { "DRPY 线路保存失败" }
                writeJson(
                    out,
                    200,
                    linkedMapOf(
                        "ok" to true,
                        "id" to saved.id,
                        "name" to saved.name,
                        "siteCount" to document.config.sites.size,
                        "warning" to result.warning,
                    ),
                )
            }
            req.path == "/api/live/save" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val source = onSaveLive(Json.text(body["id"]), Json.text(body["name"]).orEmpty(),
                    Json.text(body["url"]).orEmpty(), Json.text(body["rawJson"])?.takeIf { it.isNotBlank() })
                writeJson(out, 200, mapOf("ok" to true, "id" to source.id))
            }
            req.path == "/api/route/refresh" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val warning = onRefreshRoute(Json.text(body["id"]).orEmpty())
                writeJson(out, 200, mapOf("ok" to true, "warning" to warning))
            }
            req.path == "/api/live/refresh" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                onRefreshLive(Json.text(body["id"]).orEmpty())
                writeJson(out, 200, mapOf("ok" to true))
            }
            req.path == "/api/live/enabled" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val enabled = body["enabled"] as? Boolean ?: error("缺少启用状态")
                liveStore?.setEnabled(Json.text(body["id"]).orEmpty(), enabled) ?: error("直播源不可用")
                writeJson(out, 200, mapOf("ok" to true))
            }
            req.path == "/api/route/child" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val warning = onSelectChild(Json.text(body["id"]).orEmpty(), Json.text(body["url"]).orEmpty())
                writeJson(out, 200, mapOf("ok" to true, "warning" to warning))
            }
            req.path == "/api/route/plugin" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val result = onPluginAction(Json.text(body["id"]).orEmpty(),
                    SpiderJarSpec(Json.text(body["url"]).orEmpty(), Json.text(body["md5"]).orEmpty()),
                    Json.text(body["action"]).orEmpty(), Json.text(body["sha256"]), body["shareCloud"] == true, Json.text(body["scope"]))
                writeJson(out, 200, mapOf("ok" to true) + result)
            }
            req.path == "/api/live/push" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val name = Json.text(body["name"]).orEmpty().trim()
                val url = Json.text(body["url"]).orEmpty().trim()
                val rawJson = Json.text(body["rawJson"])?.trim()?.takeIf { it.isNotEmpty() }
                if (url.isEmpty() && rawJson == null) {
                    writeJson(out, 400, linkedMapOf("ok" to false, "error" to "请提供直播源地址或 M3U/TXT/TVBox JSON 内容"))
                    return
                }
                val saved = onPushLive(name, url, rawJson)
                writeJson(
                    out,
                    200,
                    linkedMapOf(
                        "ok" to true,
                        "kind" to "live",
                        "live" to linkedMapOf(
                            "id" to saved.id,
                            "name" to saved.name,
                            "channelCount" to saved.channelCount,
                            "groupCount" to saved.groupCount,
                        ),
                    ),
                )
            }
            req.path == "/api/live/activate" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val id = Json.text(body["id"]).orEmpty().trim()
                if (id.isEmpty()) {
                    writeJson(out, 400, linkedMapOf("ok" to false, "error" to "缺少直播源 ID"))
                    return
                }
                onActivateLive(id)
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            req.path == "/api/live/delete" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val id = Json.text(body["id"]).orEmpty().trim()
                if (id.isNotEmpty()) onDeleteLive(id)
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            req.path == "/api/route/push" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val name = Json.text(body["name"]).orEmpty().trim()
                val url = Json.text(body["url"]).orEmpty().trim()
                val rawJson = Json.text(body["rawJson"])?.trim()?.takeIf { it.isNotEmpty() }
                if (url.isEmpty() && rawJson == null) {
                    writeJson(out, 400, linkedMapOf("ok" to false, "error" to "请提供 TVBox 线路地址或 JSON 配置"))
                    return
                }
                val result = onPushRoute(name, url, rawJson)
                writeJson(
                    out,
                    200,
                    linkedMapOf(
                        "ok" to true,
                        "kind" to when {
                            result.hasRoute && result.hasLive -> "both"
                            result.hasLive -> "live"
                            else -> "route"
                        },
                        "message" to when {
                            result.warning != null -> "点播线路已保存。" + result.warning
                            result.hasRoute && result.hasLive -> "线路与 ${result.channelCount} 个直播频道推送成功！"
                            result.hasLive -> "直播源推送成功！共 ${result.channelCount} 个频道 / ${result.groupCount} 个分组"
                            else -> "线路推送成功！"
                        },
                        "route" to result.route?.let { saved ->
                            linkedMapOf(
                                "id" to saved.id,
                                "name" to saved.name,
                                "url" to saved.url,
                                "isMultiRepo" to saved.isMultiRepo,
                                "siteCount" to saved.siteCount,
                            )
                        },
                        "live" to result.liveSource?.let { saved ->
                            linkedMapOf(
                                "id" to saved.id,
                                "name" to saved.name,
                                "channelCount" to saved.channelCount,
                                "groupCount" to saved.groupCount,
                            )
                        },
                    ),
                )
            }
            req.path == "/api/route/enabled" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val enabled = body["enabled"] as? Boolean
                if (enabled == null) {
                    writeJson(out, 400, linkedMapOf("ok" to false, "error" to "缺少启用状态"))
                    return
                }
                val id = Json.text(body["id"])
                require("id" in body && (body["id"] == null || id != null)) { "缺少有效的线路 ID" }
                onSetRouteEnabled(id, enabled)
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            req.path == "/api/route/primary" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val id = Json.text(body["id"])
                require("id" in body && (body["id"] == null || id != null)) { "缺少有效的线路 ID" }
                onPromoteRoute(id)
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            req.path == "/api/route/activate" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val id = Json.text(body["id"]).orEmpty().trim()
                val subUrl = Json.text(body["subRouteUrl"])?.trim()?.takeIf { it.isNotEmpty() }
                if (id.isEmpty()) {
                    writeJson(out, 400, linkedMapOf("ok" to false, "error" to "缺少线路 ID"))
                    return
                }
                onActivateRoute(id, subUrl)
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            req.path == "/api/route/builtin" && req.method == "POST" -> {
                onUseBuiltIn()
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            req.path == "/api/route/delete" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val id = Json.text(body["id"]).orEmpty().trim()
                if (id.isNotEmpty()) onDeleteRoute(id)
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            req.path == "/api/cloud/save" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val provider = CloudDriveProvider.fromId(Json.text(body["provider"]))
                    ?: run {
                        writeJson(out, 400, linkedMapOf("ok" to false, "error" to "不支持的网盘类型"))
                        return
                    }
                val credential = Json.text(body["credential"]).orEmpty().trim()
                val userName = Json.text(body["userName"]).orEmpty().trim()
                if (credential.isEmpty()) {
                    writeJson(out, 400, linkedMapOf("ok" to false, "error" to "凭证内容不能为空"))
                    return
                }
                onCloudSaved(provider, credential, userName)
                writeJson(out, 200, linkedMapOf("ok" to true, "provider" to provider.id))
            }
            req.path == "/api/cloud/delete" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val provider = CloudDriveProvider.fromId(Json.text(body["provider"]))
                if (provider != null) onCloudDeleted(provider)
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            req.path == "/api/search/push" && req.method == "POST" -> {
                val body = Json.parseObject(req.body.toString(Charsets.UTF_8))
                val q = Json.text(body["query"]).orEmpty().trim()
                if (q.isNotEmpty()) onSearchPushed(q)
                writeJson(out, 200, linkedMapOf("ok" to true))
            }
            else -> writeResponse(out, 404, "text/plain; charset=utf-8", "Not Found".toByteArray(), responseHeaders)
        }
    }

    private fun dispatchProxy(req: HttpReq, out: OutputStream) {
        val params = LinkedHashMap<String, String>(req.query)
        for ((k, v) in req.headers) {
            if (k != TvBoxSpiderRuntime.PROXY_SCOPE_PARAM && k != TvBoxSpiderRuntime.PROXY_JAR_PARAM) params[k] = v
        }
        req.headers["range"]?.let { params["Range"] = it }
        req.headers["user-agent"]?.let { params["User-Agent"] = it }
        req.headers["referer"]?.let { params["Referer"] = it }
        if (req.body.isNotEmpty()) params["postData"] = req.body.toString(Charsets.UTF_8)
        val result = onProxyRequest(params)
        if (result == null || result.size < 3) {
            writeResponse(out, 404, "text/plain; charset=utf-8", "Not Found".toByteArray(), responseHeaders)
            return
        }
        val code = (result[0] as? Number)?.toInt() ?: 200
        val mime = result[1]?.toString().orEmpty().ifBlank { "application/octet-stream" }
        val payload = result[2]
        val extraHeaders = LinkedHashMap<String, String>(responseHeaders)
        val rawHeaders = result.getOrNull(3) as? Map<*, *>
        if (rawHeaders != null) {
            for ((k, v) in rawHeaders) {
                val name = k?.toString() ?: continue
                val value = v?.toString() ?: continue
                if (name.lowercase(Locale.ROOT) !in proxyHopHeaders && headerName.matches(name) && '\r' !in value && '\n' !in value) {
                    extraHeaders[name] = value
                }
            }
        }
        if (req.method == "HEAD") {
            if (payload is InputStream) runCatching { payload.close() }
            writeResponse(out, code, mime, ByteArray(0), extraHeaders)
        } else {
            when (payload) {
                is InputStream -> streamResponse(out, code, mime, payload, extraHeaders)
                is ByteArray -> writeResponse(out, code, mime, payload, extraHeaders)
                is String -> writeResponse(out, code, mime, payload.toByteArray(Charsets.UTF_8), extraHeaders)
                else -> writeResponse(out, code, mime, ByteArray(0), extraHeaders)
            }
        }
    }

    private fun writeJson(out: OutputStream, status: Int, data: Map<String, Any?>) {
        val bytes = Json.stringify(data).toByteArray(Charsets.UTF_8)
        writeResponse(out, status, "application/json; charset=utf-8", bytes, responseHeaders)
    }

    private fun writeResponse(
        out: OutputStream,
        status: Int,
        contentType: String,
        body: ByteArray,
        headers: Map<String, String>,
    ) {
        try {
            val sb = StringBuilder()
            sb.append("HTTP/1.1 ").append(status).append(' ').append(statusText(status)).append("\r\n")
            sb.append("Content-Type: ").append(contentType).append("\r\n")
            sb.append("Content-Length: ").append(body.size).append("\r\n")
            sb.append("Connection: close\r\n")
            for ((k, v) in headers) {
                if (!k.equals("Content-Length", true) && !k.equals("Content-Type", true)) {
                    sb.append(k).append(": ").append(v).append("\r\n")
                }
            }
            sb.append("\r\n")
            out.write(sb.toString().toByteArray(Charsets.US_ASCII))
            if (body.isNotEmpty()) out.write(body)
            out.flush()
        } catch (_: Exception) {
            // The requesting browser or player closed its socket.
        }
    }

    private fun streamResponse(
        out: OutputStream,
        status: Int,
        contentType: String,
        stream: InputStream,
        headers: Map<String, String>,
    ) {
        stream.use { input ->
            try {
                val sb = StringBuilder()
                sb.append("HTTP/1.1 ").append(status).append(' ').append(statusText(status)).append("\r\n")
                sb.append("Content-Type: ").append(contentType).append("\r\n")
                sb.append("Connection: close\r\n")
                for ((k, v) in headers) {
                    if (!k.equals("Content-Type", true)) {
                        sb.append(k).append(": ").append(v).append("\r\n")
                    }
                }
                sb.append("\r\n")
                out.write(sb.toString().toByteArray(Charsets.US_ASCII))
                val buf = ByteArray(32 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) out.write(buf, 0, n)
                }
                out.flush()
            } catch (_: Exception) {
                // Client closed range stream early (normal during ExoPlayer seek/probe).
            }
        }
    }

    private val responseHeaders = mapOf(
        "Cache-Control" to "no-store",
        "X-Content-Type-Options" to "nosniff",
    )
    private val proxyHopHeaders = setOf("connection", "transfer-encoding", "keep-alive", "proxy-connection", "trailer", "upgrade")
    private val headerName = Regex("[!#$%&'*+.^_`|~0-9A-Za-z-]+")
    private val consoleHeaders = responseHeaders + mapOf(
        "Content-Security-Policy" to "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "Referrer-Policy" to "no-referrer",
        "X-Frame-Options" to "DENY",
    )

    private data class HttpReq(
        val method: String,
        val path: String,
        val query: Map<String, String>,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private fun readRequest(input: BufferedInputStream): HttpReq? {
        val headerBuf = ByteArrayOutputStream()
        var matched = 0
        var b: Int
        while (headerBuf.size() < 64 * 1024) {
            b = input.read()
            if (b < 0) break
            headerBuf.write(b)
            matched = when {
                (matched == 0 || matched == 2) && b == '\r'.code -> matched + 1
                (matched == 1 || matched == 3) && b == '\n'.code -> matched + 1
                else -> 0
            }
            if (matched == 4) break
        }
        if (matched != 4) return null
        val headerText = headerBuf.toByteArray().toString(Charsets.UTF_8)
        val lines = headerText.split("\r\n")
        val first = lines.firstOrNull()?.split(' ') ?: return null
        if (first.size < 2) return null
        val method = first[0].uppercase(Locale.US)
        val rawTarget = first[1]
        val qIdx = rawTarget.indexOf('?')
        val path = if (qIdx >= 0) rawTarget.substring(0, qIdx) else rawTarget
        val query = LinkedHashMap<String, String>()
        if (qIdx >= 0 && qIdx + 1 < rawTarget.length) {
            for (part in rawTarget.substring(qIdx + 1).split('&')) {
                val eq = part.indexOf('=')
                if (eq > 0) {
                    val k = runCatching { URLDecoder.decode(part.substring(0, eq), "UTF-8") }.getOrDefault(part.substring(0, eq))
                    val v = runCatching { URLDecoder.decode(part.substring(eq + 1), "UTF-8") }.getOrDefault(part.substring(eq + 1))
                    query[k] = v
                }
            }
        }
        val headers = LinkedHashMap<String, String>()
        var contentLength = 0
        for (i in 1 until lines.size) {
            val line = lines[i]
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon > 0) {
                val k = line.substring(0, colon).trim().lowercase(Locale.US)
                val v = line.substring(colon + 1).trim()
                headers[k] = v
                if (k == "content-length") {
                    val limit = if (path == "/api/drpy/save") MAX_DRPY_REQUEST_BYTES else MAX_REQUEST_BYTES
                    contentLength = v.toIntOrNull()?.takeIf { it in 0..limit } ?: return null
                }
            }
        }
        val body = if (contentLength > 0) {
            val data = ByteArray(contentLength)
            var off = 0
            while (off < contentLength) {
                val n = input.read(data, off, contentLength - off)
                if (n <= 0) break
                off += n
            }
            if (off != contentLength) return null
            data
        } else ByteArray(0)
        return HttpReq(method, path, query, headers, body)
    }

    private fun statusText(code: Int): String = when (code) {
        200 -> "OK"
        204 -> "No Content"
        206 -> "Partial Content"
        302 -> "Found"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        else -> "Status"
    }

    companion object {
        private const val MANAGEMENT_PORT = 9979
        private const val PAIRING_MS = 5 * 60_000L
        private const val MAX_CLIENTS = 32
        private const val MAX_REQUEST_BYTES = 2 * 1024 * 1024
        private const val MAX_DRPY_REQUEST_BYTES = 5 * 1024 * 1024
        fun discoverLanIpv4(): String? {
            return try {
                val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
                var fallback: String? = null
                while (interfaces.hasMoreElements()) {
                    val nif = interfaces.nextElement()
                    if (!nif.isUp || nif.isLoopback || nif.isVirtual) continue
                    val name = nif.name.lowercase(Locale.US)
                    val addrs = nif.inetAddresses
                    while (addrs.hasMoreElements()) {
                        val addr = addrs.nextElement()
                        if (addr is Inet4Address && !addr.isLoopbackAddress) {
                            val ip = addr.hostAddress ?: continue
                            if (name.startsWith("wlan") || name.startsWith("eth")) return ip
                            if (fallback == null) fallback = ip
                        }
                    }
                }
                fallback
            } catch (_: Exception) {
                null
            }
        }

        private val WEB_CONSOLE_HTML: String by lazy {
            requireNotNull(TvBoxLanServer::class.java.getResourceAsStream("/tv-manager.html")) {
                "手机管理页面不可用"
            }.bufferedReader(Charsets.UTF_8).use { it.readText() }
        }
    }
}
