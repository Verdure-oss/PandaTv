package app.panda.tv.tvbox

import app.panda.tv.model.Json
import app.panda.tv.net.PublicNetwork
import okio.ByteString.Companion.decodeBase64
import java.net.URI
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

internal const val BUNDLED_DRPY_JS_API = "assets://panda/drpy.js"

internal data class DrpyDocument(
    val config: TvBoxConfig,
    val name: String,
    val canonicalJson: String,
)

/**
 * Parses TVBox repository formats:
 * - Single-repo configs (e.g. wex.json, facat.json)
 * - Multi-repo configs (`urls` / `storeHouse`)
 * - Commented JSON (`//` and block comments) and trailing commas
 * - Base64-encoded (`**` prefix or image-polyglot + `**`)
 * - TVBox AES-128-CBC hex-encoded (`2423...2324`) configs
 */
object TvBoxConfigParser {

    private const val MAX_DRPY_BYTES = 2 * 1024 * 1024
    private const val MAX_DRPY_SITES = 256
    private const val MAX_DRPY_NAME = 80
    private const val DRPY_SOURCE_URL = "drpy://local"
    private const val DRPY_FORMAT_ERROR = "DRPY 配置格式无效"
    private const val DRPY_SCRIPT_ERROR = "请使用包含 var rule = { ... } 的 DRPY 脚本"
    private const val DRPY_UNSUPPORTED_ERROR = "DRPY 线路只支持 JavaScript 爬虫站点，不支持 TVBox JAR 或普通采集配置"
    private const val DRPY_DUPLICATE_ERROR = "该 DRPY 配置中已有重复的站点标识"
    private const val DRPY_SIZE_ERROR = "DRPY 配置超出大小限制（最大 2 MB）"
    private val DRPY_JS_API = Regex("\\.m?js(?:$|[?#])", RegexOption.IGNORE_CASE)
    private val DRPY_RULE = Regex("""(?:^|[;}\r\n]|\*/)[ \t]*(?:var|let|const)\s+rule\s*=\s*\{""")
    private val DRPY_MODULE = Regex("""^[ \t]*(?:import|export)\b""", RegexOption.MULTILINE)
    private val DRPY_TITLE = Regex("""(?:^|,)\s*["']?title["']?\s*:\s*(["'])([^"'\r\n]*)\1""")
    private val DRPY_HTTP_API = Regex("^https?://", RegexOption.IGNORE_CASE)
    private val DRPY_PUBLIC_HOST_SUFFIX = Regex("(?:^|\\.)(?:localhost|local|internal|home|lan|test|invalid|onion)$", RegexOption.IGNORE_CASE)
    private val DRPY_HEADER_NAME = Regex("""^[!#$%&'*+.^_`|~\da-z-]+$""")
    private val DRPY_BLOCKED_HEADER = Regex("""^(?:host|connection|content-length|transfer-encoding|proxy-|x-panda-|x-forwarded-|x-real-ip$|forwarded$|keep-alive$|te$|trailer$|upgrade$)""")

    /**
     * Strictly parses a user-uploaded or bundled DRPY document without executing any script.
     * Only type-3 JavaScript sites are accepted: the known bundled adapter (with `ext.script`)
     * or a public HTTP(S) `.js`/`.mjs` URL. JAR, CMS and arbitrary `assets://` paths are rejected.
     */
    fun parseDrpy(raw: String): TvBoxConfig = parseDrpyDocument(raw).config

    /** Keep the uploaded code as text until the isolated spider runtime loads it. */
    internal fun parseDrpyScript(raw: String, fallbackName: String): DrpyDocument {
        require(raw.length <= MAX_DRPY_BYTES && raw.toByteArray(Charsets.UTF_8).size <= MAX_DRPY_BYTES) { DRPY_SIZE_ERROR }
        val script = raw.removePrefix("\uFEFF").trim()
        require(!script.startsWith('{') && !script.startsWith('[') && !DRPY_MODULE.containsMatchIn(script)) { DRPY_SCRIPT_ERROR }
        val declaration = DRPY_RULE.find(script) ?: throw IllegalArgumentException(DRPY_SCRIPT_ERROR)
        val start = declaration.range.last + 1
        val end = script.indexOf('}', start)
        require(end >= 0) { DRPY_SCRIPT_ERROR }
        val title = DRPY_TITLE.find(script.substring(start, end))?.groupValues?.get(2).orEmpty().trim()
        val name = title.ifEmpty { fallbackName.trim() }.ifEmpty { "DRPY 线路" }.take(MAX_DRPY_NAME)
        return parseDrpyDocument(Json.stringify(mapOf(
            "key" to "panda-local-script", "name" to name, "type" to 3,
            "api" to BUNDLED_DRPY_JS_API, "ext" to mapOf("script" to raw),
        )))
    }

    internal fun parseDrpyDocument(raw: String): DrpyDocument {
        require(raw.isNotBlank()) { DRPY_FORMAT_ERROR }
        require(raw.length <= MAX_DRPY_BYTES && raw.toByteArray(Charsets.UTF_8).size <= MAX_DRPY_BYTES) { DRPY_SIZE_ERROR }
        val root = try {
            Json.parseObject(sanitizeTvBoxJson(raw))
        } catch (error: Exception) {
            throw IllegalArgumentException(DRPY_FORMAT_ERROR, error)
        }
        require(root["spider"] == null) { DRPY_UNSUPPORTED_ERROR }
        require(root["jar"].let { it == null || it is String && it.isBlank() }) { DRPY_UNSUPPORTED_ERROR }

        val listed = root["sites"] as? List<*> ?: emptyList<Any?>()
        val rawSites = if (listed.isNotEmpty()) listed else if (Json.text(root["api"]) != null) listOf(root) else emptyList()
        require(rawSites.isNotEmpty()) { DRPY_UNSUPPORTED_ERROR }
        require(rawSites.size <= MAX_DRPY_SITES) { "DRPY 线路每份最多支持 $MAX_DRPY_SITES 个站点" }

        val flags = Json.list(root["flags"]).mapNotNull { Json.text(it) }.take(128)
        val seenKeys = HashSet<String>()
        val sites = ArrayList<TvBoxSite>(rawSites.size)
        val canonicalSites = ArrayList<Map<String, Any?>>(rawSites.size)
        for ((index, entry) in rawSites.withIndex()) {
            @Suppress("UNCHECKED_CAST")
            val row = entry as? Map<String, Any?> ?: throw IllegalArgumentException(DRPY_FORMAT_ERROR)
            require(row.isNotEmpty()) { DRPY_FORMAT_ERROR }
            require(drpyType(row["type"]) == 3) { DRPY_UNSUPPORTED_ERROR }
            require(row["jar"].let { it == null || it is String && it.isBlank() }) { DRPY_UNSUPPORTED_ERROR }

            val rawApi = Json.text(row["api"]) ?: throw IllegalArgumentException(DRPY_UNSUPPORTED_ERROR)
            require(!rawApi.startsWith("csp_", ignoreCase = true)) { DRPY_UNSUPPORTED_ERROR }
            val bundled = rawApi == BUNDLED_DRPY_JS_API
            val api = if (bundled) BUNDLED_DRPY_JS_API else normalizeDrpyExternalJs(rawApi)
            val parsedExtension = if (bundled) drpyExtensionObject(row["ext"]) else null
            if (bundled) {
                val script = parsedExtension?.get("script") as? String
                require(!script.isNullOrBlank()) { DRPY_UNSUPPORTED_ERROR }
                require(script.toByteArray(Charsets.UTF_8).size <= MAX_DRPY_BYTES) { DRPY_SIZE_ERROR }
            }
            val extension = drpyCanonicalExtension(row["ext"], parsedExtension)
            if (!bundled && extension is String) {
                require(!extension.startsWith("./") && !extension.startsWith("../") && !extension.startsWith("//")) {
                    DRPY_UNSUPPORTED_ERROR
                }
            }

            val rawKey = Json.text(row["key"]).orEmpty()
            val rawName = Json.text(row["name"]).orEmpty()
            val key = rawKey.ifEmpty { rawName.ifEmpty { index.toString() } }
            require(seenKeys.add(key)) { DRPY_DUPLICATE_ERROR }
            val name = (rawName.ifEmpty { rawKey }.ifEmpty { api }).take(MAX_DRPY_NAME)
            val searchable = drpySearchable(row["searchable"])
            val quickSearch = (row["quickSearch"] as? Number)?.toInt()?.let { it != 0 } ?: searchable
            val filterable = (row["filterable"] as? Number)?.toInt()?.let { it != 0 } ?: false
            val playerType = (row["playerType"] as? Number)?.toInt() ?: 0
            val headers = drpyHeaders(row["header"] ?: row["headers"])
            val encodedExt = when (extension) {
                null, is String -> extension as? String ?: ""
                else -> Json.stringify(extension)
            }
            sites.add(
                TvBoxSite(
                    key = key,
                    name = name,
                    type = 3,
                    api = api,
                    searchable = searchable,
                    quickSearch = quickSearch,
                    filterable = filterable,
                    ext = encodedExt,
                    jar = "",
                    playerType = playerType,
                    headers = headers,
                )
            )
            val canonical = linkedMapOf<String, Any?>(
                "key" to key,
                "name" to name,
                "type" to 3,
                "api" to api,
                "searchable" to if (searchable) 1 else 0,
                "quickSearch" to if (quickSearch) 1 else 0,
                "filterable" to if (filterable) 1 else 0,
            )
            if (playerType != 0) canonical["playerType"] = playerType
            if (headers.isNotEmpty()) canonical["header"] = headers
            if (extension != null) canonical["ext"] = extension
            canonicalSites.add(canonical)
        }

        val rootName = Json.text(root["name"]).orEmpty().take(MAX_DRPY_NAME)
        val canonicalRoot = linkedMapOf<String, Any?>()
        if (rootName.isNotEmpty()) canonicalRoot["name"] = rootName
        canonicalRoot["sites"] = canonicalSites
        if (flags.isNotEmpty()) canonicalRoot["flags"] = flags
        val canonicalJson = Json.stringify(canonicalRoot)
        require(canonicalJson.toByteArray(Charsets.UTF_8).size <= MAX_DRPY_BYTES) { DRPY_SIZE_ERROR }
        val config = TvBoxConfig(sourceUrl = DRPY_SOURCE_URL, sites = sites, flags = flags)
        return DrpyDocument(config, rootName, canonicalJson)
    }

    private fun drpyType(raw: Any?): Int? = when (raw) {
        null -> 3
        is Number -> raw.toDouble().takeIf { it.isFinite() && it == 3.0 }?.toInt()
        is String -> raw.trim().toDoubleOrNull()?.takeIf { it == 3.0 }?.toInt()
        else -> null
    }

    private fun drpySearchable(raw: Any?): Boolean = when (raw) {
        null -> true
        is Boolean -> raw
        is Number -> raw.toDouble().let { it.isFinite() && it != 0.0 }
        is String -> raw != "0"
        else -> true
    }

    private fun normalizeDrpyExternalJs(raw: String): String {
        require(DRPY_HTTP_API.containsMatchIn(raw) && DRPY_JS_API.containsMatchIn(raw)) { DRPY_UNSUPPORTED_ERROR }
        val clean = raw.substringBefore('#').trim()
        require(clean.isNotEmpty() && clean.length <= 4096 && DRPY_JS_API.containsMatchIn(clean)) { DRPY_UNSUPPORTED_ERROR }
        val uri = runCatching { URI(clean) }.getOrNull() ?: throw IllegalArgumentException(DRPY_UNSUPPORTED_ERROR)
        val scheme = uri.scheme?.lowercase(Locale.US)
        require((scheme == "http" || scheme == "https") && uri.userInfo.isNullOrEmpty()) { DRPY_UNSUPPORTED_ERROR }
        val host = uri.host?.lowercase(Locale.US)?.trimEnd('.') ?: throw IllegalArgumentException(DRPY_UNSUPPORTED_ERROR)
        val bareHost = host.trimStart('[').trimEnd(']')
        require((bareHost.contains(':') || host.contains('.')) && !DRPY_PUBLIC_HOST_SUFFIX.containsMatchIn(host)) {
            DRPY_UNSUPPORTED_ERROR
        }
        try {
            PublicNetwork.validatePublicUrl(clean)
        } catch (error: Exception) {
            throw IllegalArgumentException(DRPY_UNSUPPORTED_ERROR, error)
        }
        return clean
    }

    private fun drpyExtensionObject(raw: Any?): Map<String, Any?>? {
        return when (raw) {
            is Map<*, *> -> LinkedHashMap<String, Any?>().also { out ->
                for ((key, value) in raw) if (key is String) out[key] = value
            }
            is String -> {
                val parsed = try {
                    Json.parse(raw.trim())
                } catch (error: Exception) {
                    throw IllegalArgumentException(DRPY_FORMAT_ERROR, error)
                }
                @Suppress("UNCHECKED_CAST")
                parsed as? Map<String, Any?>
            }
            else -> null
        }
    }

    private fun drpyCanonicalExtension(raw: Any?, parsedObject: Map<String, Any?>?): Any? {
        if (parsedObject != null) return parsedObject
        return when (raw) {
            null -> null
            is String -> raw.trim()
            is Map<*, *>, is List<*>, is Number, is Boolean -> raw
            else -> null
        }
    }

    private fun drpyHeaders(raw: Any?): Map<String, String> {
        val source: Map<*, *> = when (raw) {
            is Map<*, *> -> raw
            is String -> runCatching { Json.parseObject(raw) }.getOrNull() ?: emptyMap<String, Any?>()
            else -> return emptyMap()
        }
        val out = java.util.TreeMap<String, String>()
        for ((rawKey, rawValue) in source) {
            val key = rawKey?.toString()?.lowercase(Locale.US) ?: continue
            if (!DRPY_HEADER_NAME.matches(key) || DRPY_BLOCKED_HEADER.containsMatchIn(key)) continue
            val value = (rawValue as? String)?.trim() ?: continue
            val limit = if (key == "cookie" || key == "authorization") 16_384 else 1024
            if (value.isEmpty() || value.length > limit || value.any { it !in '\u0020'..'\u007E' }) continue
            out[key] = value
            if (out.size >= 64) break
        }
        return LinkedHashMap(out)
    }

    fun parse(rawBytes: ByteArray, baseUrl: String): ParsedTvBoxPayload {
        val jsonText = decodePayloadText(rawBytes)
        if (baseUrl.isNotBlank()) TvBoxVodImport.cmsSite(jsonText, baseUrl)?.let { site ->
            return ParsedTvBoxPayload.SingleConfig(TvBoxConfig(sourceUrl = baseUrl, sites = listOf(site), vodOnly = true))
        }
        return parseJsonText(jsonText, baseUrl)
    }

    fun parseJsonText(rawText: String, baseUrl: String): ParsedTvBoxPayload {
        val cleaned = sanitizeTvBoxJson(rawText)
        val root = Json.parseObject(cleaned)

        // Multi-repo format: {"urls": [{"url": "...", "name": "..."}]} or {"storeHouse": [...]}
        val rawUrls = Json.list(root["urls"]) + Json.list(root["storeHouse"])
        if (rawUrls.isNotEmpty() && Json.list(root["sites"]).isEmpty()) {
            val routes = ArrayList<TvBoxSubRoute>(rawUrls.size)
            val seenUrls = HashSet<String>()
            for (entry in rawUrls) {
                val row = Json.row(entry)
                val rawUrl = (row["url"] ?: row["sourceUrl"]) as? String ?: continue
                val resolved = resolveUrl(baseUrl, rawUrl.trim())
                if (resolved.isBlank()) continue
                val name = ((row["name"] ?: row["sourceName"]) as? String)?.trim().takeUnless { it.isNullOrEmpty() }
                    ?: guessNameFromUrl(resolved)
                if (seenUrls.add(canonicalTvBoxUrl(resolved))) routes.add(TvBoxSubRoute(name = name, url = resolved))
            }
            if (routes.isNotEmpty()) return ParsedTvBoxPayload.MultiRepo(routes)
        }

        val (spiderUrl, spiderMd5) = splitSpider(Json.text(root["spider"]).orEmpty(), baseUrl)
        val wallpaper = resolveUrl(baseUrl, Json.text(root["wallpaper"]).orEmpty())
        val logo = resolveUrl(baseUrl, Json.text(root["logo"]).orEmpty())
        val danmaku = Json.text(root["danmaku"]).orEmpty()
        val lives = parseLives(root["lives"], baseUrl)

        val sites = ArrayList<TvBoxSite>()
        for (entry in Json.list(root["sites"])) {
            val row = Json.row(entry)
            val api = Json.text(row["api"])?.trim().orEmpty()
            if (api.isEmpty()) continue
            val type = row["type"]?.toString()?.toIntOrNull() ?: 3
            val key = Json.text(row["key"]) ?: if (type == 0 || type == 1 || type == 4) api else continue
            val name = Json.text(row["name"]).orEmpty()
            val searchable = row["searchable"] !in listOf(0, 0L, 0.0, "0", false)
            val quickSearch = (row["quickSearch"] as? Number)?.toInt()?.let { it != 0 } ?: searchable
            val filterable = (row["filterable"] as? Number)?.toInt()?.let { it != 0 } ?: false
            val playerType = (row["playerType"] as? Number)?.toInt() ?: 0
            val ext = encodeExt(row["ext"], baseUrl)
            val jar = splitSpider(Json.text(row["jar"]).orEmpty(), baseUrl).let { (u, md5) ->
                if (md5.isNotEmpty()) "$u;md5;$md5" else u
            }
            val headers = parseHeaderMap(row["header"] ?: row["headers"])
            sites.add(
                TvBoxSite(
                    key = key,
                    name = name.ifEmpty { key },
                    type = type,
                    api = if (type == 0 || type == 1 || type == 4 || (type == 3 && !api.startsWith("csp_"))) resolveUrl(baseUrl, api) else api,
                    searchable = searchable,
                    quickSearch = quickSearch,
                    filterable = filterable,
                    ext = ext,
                    jar = jar,
                    playerType = playerType,
                    headers = headers,
                )
            )
        }

        val parses = ArrayList<TvBoxParse>()
        for (entry in Json.list(root["parses"])) {
            val row = Json.row(entry)
            val url = Json.text(row["url"])?.trim().orEmpty()
            if (url.isEmpty()) continue
            val name = Json.text(row["name"])?.trim().orEmpty().ifEmpty { "解析" }
            val type = (row["type"] as? Number)?.toInt() ?: 0
            val extRow = Json.row(row["ext"])
            val headers = parseHeaderMap(extRow["header"] ?: row["header"])
            parses.add(TvBoxParse(name, type, if (type == 0 || type == 1) resolveUrl(baseUrl, url) else url, headers, extRow))
        }

        val hostHeaders = ArrayList<TvBoxHostHeader>()
        for (entry in Json.list(root["headers"])) {
            val row = Json.row(entry)
            val host = Json.text(row["host"])?.trim().orEmpty()
            val map = parseHeaderMap(row["header"])
            if (host.isNotEmpty() && map.isNotEmpty()) {
                hostHeaders.add(TvBoxHostHeader(host, map))
            }
        }

        if (sites.isEmpty() && lives.isNotEmpty() && root["sites"] == null) {
            return ParsedTvBoxPayload.LiveOnly(lives)
        }

        return ParsedTvBoxPayload.SingleConfig(
            TvBoxConfig(
                sourceUrl = baseUrl,
                spider = spiderUrl,
                spiderMd5 = spiderMd5,
                wallpaper = wallpaper,
                logo = logo,
                danmaku = danmaku,
                sites = sites,
                parses = parses,
                hostHeaders = hostHeaders,
                lives = lives,
                flags = Json.list(root["flags"]).mapNotNull { Json.text(it) },
            )
        )
    }

    fun decodePayloadText(rawBytes: ByteArray): String {
        val rawStr = rawBytes.toString(Charsets.UTF_8).trimStart('\uFEFF').trim()
        if (rawStr.startsWith("{") || rawStr.startsWith("[") || rawStr.startsWith("//") || rawStr.startsWith("/*")) {
            return rawStr
        }

        // Standard TVBox Base64 marker "**" (either at start or appended after image bytes).
        val markerIdx = rawStr.indexOf("**")
        if (markerIdx >= 0) {
            val b64 = rawStr.substring(markerIdx + 2).replace(Regex("\\s+"), "")
            val decoded = b64.decodeBase64()?.utf8()
            if (!decoded.isNullOrBlank() && (decoded.trimStart().startsWith("{") || decoded.trimStart().startsWith("//"))) {
                return decoded
            }
        }

        // TVBox AES-128-CBC hex format: "2423<keyHex>2324<cipherHex><ivHex(26 chars)>"
        if (rawStr.startsWith("2423") && rawStr.contains("2324")) {
            decryptTvBoxHex(rawStr)?.let { return it }
        }

        // Plain Base64 fallback
        val directB64 = rawStr.replace(Regex("\\s+"), "").decodeBase64()?.utf8()
        if (!directB64.isNullOrBlank() && directB64.trimStart().startsWith("{")) {
            return directB64
        }

        return rawStr
    }

    fun decryptTvBoxHex(hex: String): String? {
        return try {
            val clean = hex.replace(Regex("\\s+"), "")
            val sep = clean.indexOf("2324")
            if (!clean.startsWith("2423") || sep <= 4 || clean.length < sep + 4 + 26) return null
            val keyRaw = hexToBytes(clean.substring(4, sep)).toString(Charsets.UTF_8)
            val keyBytes = keyRaw.padEnd(16, '0').substring(0, 16).toByteArray(Charsets.UTF_8)
            val ivHex = clean.substring(clean.length - 26)
            val ivRaw = hexToBytes(ivHex).toString(Charsets.UTF_8)
            val ivBytes = ivRaw.padEnd(16, '0').substring(0, 16).toByteArray(Charsets.UTF_8)
            val cipherBytes = hexToBytes(clean.substring(sep + 4, clean.length - 26))
            val cipher = Cipher.getInstance("AES/CBC/PKCS5Padding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), IvParameterSpec(ivBytes))
            cipher.doFinal(cipherBytes).toString(Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Strips `//` and `/* */` comments outside JSON string literals and removes trailing commas
     * so real-world TVBox JSON5-like configs parse cleanly with our strict Json parser.
     */
    fun sanitizeTvBoxJson(input: String): String {
        val clean = input.trimStart('\uFEFF')
        val noComments = StringBuilder(clean.length)
        var i = 0
        var inString = false
        var escaped = false
        while (i < clean.length) {
            val c = clean[i]
            if (inString) {
                noComments.append(c)
                if (escaped) {
                    escaped = false
                } else if (c == '\\') {
                    escaped = true
                } else if (c == '"') {
                    inString = false
                }
                i++
                continue
            }
            if (c == '"') {
                inString = true
                noComments.append(c)
                i++
            } else if (c == '/' && i + 1 < clean.length && clean[i + 1] == '/') {
                i += 2
                while (i < clean.length && clean[i] != '\n' && clean[i] != '\r') i++
            } else if (c == '/' && i + 1 < clean.length && clean[i + 1] == '*') {
                i += 2
                while (i + 1 < clean.length && !(clean[i] == '*' && clean[i + 1] == '/')) i++
                i += 2
            } else {
                noComments.append(c)
                i++
            }
        }

        // Remove trailing commas before `}` or `]` outside strings.
        val src = noComments.toString()
        val out = StringBuilder(src.length)
        i = 0
        inString = false
        escaped = false
        while (i < src.length) {
            val c = src[i]
            if (inString) {
                out.append(c)
                if (escaped) escaped = false
                else if (c == '\\') escaped = true
                else if (c == '"') inString = false
                i++
                continue
            }
            if (c == '"') {
                inString = true
                out.append(c)
                i++
            } else if (c == ',') {
                var j = i + 1
                while (j < src.length && src[j].isWhitespace()) j++
                if (j < src.length && (src[j] == '}' || src[j] == ']')) {
                    i++ // skip trailing comma
                } else {
                    out.append(c)
                    i++
                }
            } else {
                out.append(c)
                i++
            }
        }
        return out.toString().trim()
    }

    fun splitSpider(raw: String, baseUrl: String): Pair<String, String> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return "" to ""
        val parts = trimmed.split(";md5;", ignoreCase = true)
        val urlPart = resolveUrl(baseUrl, parts[0].trim())
        val md5Part = parts.getOrNull(1)?.trim()?.lowercase().orEmpty()
        return urlPart to md5Part
    }

    fun resolveUrl(baseUrl: String, target: String): String {
        val t = target.trim()
        if (t.isEmpty()) return ""
        if (t.startsWith("http://", ignoreCase = true) || t.startsWith("https://", ignoreCase = true)) return t
        if (t.startsWith("//")) return "https:$t"
        if (baseUrl.isBlank()) return t
        return try {
            if ('{' in t) {
                // Resolve relative guide and catch-up templates before substituting station and time.
                URI(baseUrl).resolve(t.replace("{", "%7B").replace("}", "%7D")).toString()
                    .replace("%7B", "{").replace("%7D", "}")
            } else URI(baseUrl).resolve(t).toString()
        } catch (_: Exception) {
            t
        }
    }

    fun guessNameFromUrl(url: String): String {
        return try {
            val uri = URI(url)
            val seg = uri.path?.split('/')?.lastOrNull { it.isNotBlank() }?.substringBeforeLast('.')
            if (!seg.isNullOrBlank()) "$seg (${uri.host ?: ""})".trim()
            else uri.host ?: "自定义线路"
        } catch (_: Exception) {
            "自定义线路"
        }
    }

    /**
     * TVBox `lives` supports two shapes:
     * - modern: `{"name":"电视直播","type":"m3u","url":"https://...","ua":"...","header":{...}}`
     * - legacy: `{"group":"央视频道","channels":[{"name":"CCTV1","urls":["http://..."]}]}`
     * Both are normalized into [TvBoxLiveSpec] so the live importer can fetch or expand them.
     */
    fun parseLives(raw: Any?, baseUrl: String): List<TvBoxLiveSpec> {
        val out = ArrayList<TvBoxLiveSpec>()
        if (raw is String) {
            val value = raw.trim()
            if (value.isNotEmpty()) {
                out.add(TvBoxLiveSpec(name = "", url = resolveLiveUrl(baseUrl, value)))
            }
            return out
        }
        for (entry in Json.list(raw)) {
            val row = Json.row(entry)
            val name = Json.text(row["name"]).orEmpty()
            val groupName = Json.text(row["group"]).orEmpty()
            val spec = TvBoxLiveSpec(
                name = name.ifBlank { groupName },
                type = Json.text(row["type"]).orEmpty(),
                userAgent = Json.text(row["ua"]) ?: Json.text(row["userAgent"]).orEmpty(),
                headers = parseLiveHeaderMap(row["header"] ?: row["headers"]),
                epg = resolveUrl(baseUrl, Json.text(row["epg"]).orEmpty()),
                logo = resolveUrl(baseUrl, Json.text(row["logo"]).orEmpty()),
            )
            val channels = Json.list(row["channels"])
            if (channels.isNotEmpty()) {
                val seeds = ArrayList<TvBoxLiveSeed>()
                for (channelEntry in channels) {
                    val channel = Json.row(channelEntry)
                    val channelName = Json.text(channel["name"]) ?: continue
                    val urls = Json.list(channel["urls"]).mapNotNull { Json.text(it)?.let { resolveLiveUrl(baseUrl, it) } }
                        .ifEmpty { listOfNotNull(Json.text(channel["url"])?.let { resolveLiveUrl(baseUrl, it) }) }
                    if (urls.isEmpty()) continue
                    seeds.add(
                        TvBoxLiveSeed(
                            name = channelName,
                            group = Json.text(channel["group"]) ?: groupName,
                            urls = urls,
                            logo = Json.text(channel["logo"]).orEmpty(),
                        )
                    )
                }
                if (seeds.isNotEmpty()) {
                    out.add(spec.copy(inlineChannels = seeds))
                }
                continue
            }

            val url = Json.text(row["url"]) ?: Json.text(row["urls"]) ?: Json.text(row["sourceUrl"]).orEmpty()
            val inline = Json.list(row["urls"]).mapNotNull { Json.text(it)?.let { resolveLiveUrl(baseUrl, it) } }
            if (url.isBlank() && inline.isEmpty()) continue
            out.add(
                spec.copy(
                    url = if (url.isNotBlank()) resolveLiveUrl(baseUrl, url) else "",
                    inlineChannels = if (inline.isNotEmpty()) listOf(TvBoxLiveSeed(name = name.ifBlank { groupName }, urls = inline)) else emptyList(),
                )
            )
        }
        return out
    }

    private fun resolveLiveUrl(baseUrl: String, url: String): String {
        val trimmed = url.trim()
        if (trimmed.startsWith("proxy://", ignoreCase = true)) return trimmed
        return resolveUrl(baseUrl, trimmed)
    }

    private fun parseLiveHeaderMap(raw: Any?): Map<String, String> {
        when (raw) {
            null -> return emptyMap()
            is Map<*, *> -> return parseHeaderMap(raw)
            is String -> {
                val out = LinkedHashMap<String, String>()
                val text = raw.trim()
                if (text.isEmpty()) return out
                val separators = if (text.contains('&')) '&' else '#'
                for (part in text.split(separators)) {
                    val at = part.indexOf('@')
                    val colon = part.indexOf(':')
                    when {
                        at > 0 -> out[part.substring(0, at).trim()] = part.substring(at + 1).trim()
                        colon > 0 -> out[part.substring(0, colon).trim()] = part.substring(colon + 1).trim()
                    }
                }
                return out
            }
            else -> return emptyMap()
        }
    }

    private fun encodeExt(raw: Any?, baseUrl: String): String {
        return when (raw) {
            null -> ""
            is String -> {
                val trimmed = raw.trim()
                if (trimmed.startsWith("./") || trimmed.startsWith("../")) resolveUrl(baseUrl, trimmed)
                else trimmed
            }
            is Map<*, *>, is List<*> -> Json.stringify(raw)
            else -> raw.toString()
        }
    }

    private fun parseHeaderMap(raw: Any?): Map<String, String> {
        val map = raw as? Map<*, *> ?: return emptyMap()
        val out = LinkedHashMap<String, String>(map.size)
        for ((k, v) in map) {
            val key = k?.toString()?.trim().orEmpty()
            val value = v?.toString()?.trim().orEmpty()
            if (key.isNotEmpty() && value.isNotEmpty()) out[key] = value
        }
        return out
    }

    private fun hexToBytes(hex: String): ByteArray {
        val len = hex.length / 2
        val out = ByteArray(len)
        for (i in 0 until len) {
            out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
        return out
    }
}
