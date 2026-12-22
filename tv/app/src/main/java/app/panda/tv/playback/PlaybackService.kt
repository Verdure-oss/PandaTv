package app.panda.tv.playback

import app.panda.tv.model.Adult
import app.panda.tv.model.Availability
import app.panda.tv.model.Copy
import app.panda.tv.model.Json
import app.panda.tv.model.MediaItem
import app.panda.tv.model.MediaType
import app.panda.tv.model.PlaySources
import app.panda.tv.model.Playback
import app.panda.tv.model.Quality
import app.panda.tv.model.Rules
import app.panda.tv.model.SourceOption
import app.panda.tv.data.Taxonomy
import app.panda.tv.net.PublicNetwork
import app.panda.tv.state.SourceHealthStore
import app.panda.tv.tvbox.BUILTIN_DRPY_ID
import app.panda.tv.tvbox.BUNDLED_DRPY_JS_API
import app.panda.tv.tvbox.CloudDriveProvider
import app.panda.tv.tvbox.CustomRouteResolver
import app.panda.tv.tvbox.TvBoxSite
import app.panda.tv.tvbox.TvBoxSpiderRuntime
import app.panda.tv.tvbox.TvBoxVod
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import java.text.Normalizer
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.max

data class Episode(
    val title: String,
    val url: String,
    val format: String, // "hls" | "mp4" | "tvbox"
    val number: Int? = null,
    val tvBoxSiteKey: String? = null,
    val tvBoxPlayFlag: String? = null,
    val tvBoxRawId: String? = null,
)

data class Line(
    val name: String,
    val episodes: List<Episode>,
) {
    val positionalKeys: List<String> by lazy {
        val labels = episodes.map { episode ->
            val issue = PlaybackMatchers.issueKey(episode.title)
            if (issue.date == null && issue.rest.isEmpty()) "" else issue.date.orEmpty() + ":" + issue.rest
        }
        val counts = labels.groupingBy { it }.eachCount()
        val digest = MessageDigest.getInstance("SHA-256")
        episodes.mapIndexed { index, episode ->
            val label = labels[index]
            val identity = if (label.isNotEmpty() && counts[label] == 1) "title:$label" else "media:" + episode.url
            digest.digest(identity.toByteArray(Charsets.UTF_8)).toHexString()
        }
    }
}

data class WorkHints(
    val single: Boolean? = null,
    val aliases: List<String>? = null,
    val totalEpisodes: Int? = null,
)

data class TitleKey(val base: String, val season: Int, val dubbed: Boolean)
data class EpisodeRange(val name: String, val first: Int, val last: Int)
data class RecordMatch(val range: EpisodeRange? = null, val weak: Boolean = false, val requiresEpisodes: Boolean = false)
data class Issue(val date: String? = null, val rest: String)
data class Numbering(
    val byNumber: Map<Int, Episode>,
    val numeric: Boolean,
    val titled: Boolean,
    val count: Int,
)

data class ManifestVariant(
    val url: String,
    val quality: Quality? = null,
    val bandwidth: Int,
    val audioGroup: String? = null,
)

data class Candidate(
    val source: PlaySource,
    val vodId: String,
    val lines: List<Line>,
    val dubbed: Boolean,
    val weak: Boolean,
    val run: Int? = null,
    val defaultRules: SourceRules? = null,
    val metadataMissing: Boolean = false,
    val categoryFallback: Boolean = false,
)

data class RawVod(
    val vodId: String?,
    val vodName: String?,
    val vodYear: String?,
    val typeName: String?,
    val vodPlayFrom: String?,
    val vodPlayUrl: String?,
    val vodArea: String? = null,
)

object PlaybackMatchers {
    private val LANGUAGE_RE = Regex("(?:国语版?|普通话版?|粤语版?|英语版?|日语版?|韩语版?|泰语版?|中字|双语|高清|完整版|未删减版)$")
    private val CJK_DIGIT = mapOf('零' to 0, '一' to 1, '二' to 2, '两' to 2, '三' to 3, '四' to 4, '五' to 5, '六' to 6, '七' to 7, '八' to 8, '九' to 9)
    private val ORDINAL_RE = Regex("^(?:([一二两三四五六七八九])?十)?([一二两三四五六七八九])?$")
    private val INVISIBLE_RE = Regex("[\\u200b-\\u200f\\u202a-\\u202e\\u2060\\ufeff]")
    private val PUNCT_RE = Regex("[\\s·・:：!！?？,，。.'\"“”‘’《》【】\\[\\]（）()_\\-—~△]")
    private val SEASON_CN_RE = Regex("^(.+?)第([一二两三四五六七八九十\\d]{1,3})季$")
    private val SEASON_EN_RE = Regex("^(.+?)season(\\d{1,2})$")
    private val SEASON_NUM_RE = Regex("^(.*\\D)(\\d{1,2})$")
    private val EP_RANGE_RE = Regex("^(.+?)\\s*第?\\s*(\\d{1,4})\\s*[-—~至]\\s*(\\d{1,4})\\s*[集话]$")
    private val NOT_FEATURE_RE = Regex("预告|解说|花絮|幕后|速看|精彩片段")
    private val REGION_NOTE_RE = Regex("\\s*[（(][^（()）]{1,8}[)）]$")
    private val SEARCH_SEASON_RE = Regex("\\s*(?:第[一二两三四五六七八九十\\d]{1,3}季|season\\s*\\d{1,2}|(?<=\\D)\\d{1,2})$", RegexOption.IGNORE_CASE)
    private val SEARCH_CHUNK_RE = Regex("[\\s·・:：!！?？,，。.'\"“”‘’《》【】\\[\\]（）()_\\-—~△]+")
    private val CJK_CHAR_RE = Regex("[\\u3400-\\u9fff]")
    private val EP_TRAILER_RE = Regex("预告|先导片(?=[.\\s【（(]|$)|片头|片尾|花絮|特辑|解说|彩蛋|幕后|速看|速读|\\d+\\s*分钟看完|品[《〈]|剧情梗概|整体评价|有声(?:书|小说)|影评|书评|精彩片段")
    private val TVBOX_SIZE_TAG_RE = Regex("\\s*[\\[【（(]\\s*\\d+(?:\\.\\d+)?\\s*[KMGT]i?B?\\s*[\\]】）)]\\s*$", RegexOption.IGNORE_CASE)
    private val TVBOX_EXT_RE = Regex("\\.(?:mp4|mkv|avi|ts|flv|mov|wmv|rmvb|webm|m3u8)$", RegexOption.IGNORE_CASE)
    private val TVBOX_SXXEXX_RE = Regex("S\\d{1,2}\\s*E(\\d{1,4})(?!\\d)", RegexOption.IGNORE_CASE)
    private val TVBOX_CN_EP_RE = Regex("第\\s*(\\d{1,4})\\s*[集话期](?!\\s*[上下中])")
    private val TVBOX_EP_TOKEN_RE = Regex("(?:^|[\\s._\\-\\[\\(（【])(?:EP?|E)(\\d{1,4})(?=[\\s._\\-\\]\\)）】]|$)", RegexOption.IGNORE_CASE)
    private val TVBOX_TRAILING_NUM_RE = Regex("(?:^|[\\s._\\-\\[\\(（【])(\\d{1,4})$")
    private val TVBOX_RES_NUMS = setOf(360, 480, 540, 720, 1080, 1440, 2160, 4320)
    private val EP_NUM_CN_RE = Regex("^(?:第)?0*(\\d+)(?:集|期|话|回)?(?:已?完结|大结局|完)?$")
    private val EP_NUM_EN_RE = Regex("^(?:EP|E)0*(\\d+)$", RegexOption.IGNORE_CASE)
    private val COUNTER_RE = Regex("^(?:第)?\\d{1,4}(?:集|期|话|回)?$|^(?:EP|E)\\d+$", RegexOption.IGNORE_CASE)
    private val ISSUE_BARE_RE = Regex("[\\s()（）\\[\\]【】\\-_.·:：]")
    private val ISSUE_DATE_RE = Regex("(?:^|\\D)(20\\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01]))(?!\\d)")
    private val ISSUE_PREFIX_RE = Regex("^第?期")
    private val VARIANT_RES_RE = Regex("RESOLUTION=(\\d+)x(\\d+)")
    private val VARIANT_BW_RE = Regex("(?:^|[,:])BANDWIDTH=(\\d+)")
    private val COUNTRY_NAMES = Taxonomy.REGIONS.getValue(MediaType.TV).filter { it !in Taxonomy.REGION_GROUPS }.toSet()
    private val COUNTRY_ALIASES = mapOf("大陆" to "中国大陆", "内地" to "中国大陆", "中国" to "中国大陆", "香港" to "中国香港", "台湾" to "中国台湾")

    private fun countries(raw: String?): List<String> = nfkc(raw.orEmpty()).split(Regex("[\\s/,，、;；|]+"))
        .map { COUNTRY_ALIASES[it] ?: it }.filter { it in COUNTRY_NAMES }

    private fun nfkc(raw: String): String = Normalizer.normalize(raw, Normalizer.Form.NFKC)

    fun ordinal(raw: String): Int? {
        if (Regex("^\\d{1,3}$").matches(raw)) return raw.toIntOrNull()
        if (raw.isEmpty()) return null
        val m = ORDINAL_RE.matchEntire(raw) ?: return null
        val tens = if ('十' in raw) (m.groupValues[1].firstOrNull()?.let { CJK_DIGIT[it] } ?: 1) * 10 else 0
        val ones = m.groupValues[2].firstOrNull()?.let { CJK_DIGIT[it] } ?: 0
        val total = tens + ones
        return if (total > 0) total else null
    }

    fun squash(raw: String): String =
        PUNCT_RE.replace(INVISIBLE_RE.replace(nfkc(raw).lowercase(Locale.US), ""), "")

    fun normalizedTitle(raw: String): String =
        LANGUAGE_RE.replace(squash(raw), "")

    fun titleKey(raw: String): TitleKey {
        val flat = squash(raw)
        val plain = LANGUAGE_RE.replace(flat, "")
        val season = SEASON_CN_RE.matchEntire(plain)
            ?: SEASON_EN_RE.matchEntire(plain)
            ?: SEASON_NUM_RE.matchEntire(plain)
        val num = season?.let { ordinal(it.groupValues[2]) }
        return if (season != null && num != null) {
            TitleKey(season.groupValues[1], num, plain != flat)
        } else {
            TitleKey(plain, 1, plain != flat)
        }
    }

    fun classifySourceType(raw: String): MediaType? = when {
        Regex("动漫|动画").containsMatchIn(raw) -> MediaType.ANIME
        Regex("纪录|记录").containsMatchIn(raw) -> MediaType.DOC
        Regex("综艺|晚会|脱口秀|真人秀").containsMatchIn(raw) -> MediaType.VARIETY
        Regex("片$|电影").containsMatchIn(raw) -> MediaType.MOVIE
        Regex("剧$|剧集|电视|连续剧|短剧").containsMatchIn(raw) -> MediaType.TV
        else -> null
    }

    fun episodeRange(alias: String): EpisodeRange? {
        val m = EP_RANGE_RE.matchEntire(nfkc(alias).trim()) ?: return null
        val name = m.groupValues[1].trim()
        if (name == "第") return null
        val first = m.groupValues[2].toIntOrNull() ?: return null
        val last = m.groupValues[3].toIntOrNull() ?: return null
        return if (first >= 1 && last >= first) EpisodeRange(name, first, last) else null
    }

    fun runOf(line: Line, range: EpisodeRange): Line? {
        val numbered = line.episodes.filter { it.number != null && it.number >= 1 }
        if (numbered.isEmpty() || numbered.size < line.episodes.size * 0.9) return null
        val maxNum = numbered.maxOf { it.number!! }
        if (maxNum > line.episodes.size * 3 + 10) return null
        val times = HashMap<Int, Int>()
        for (ep in numbered) {
            val n = ep.number!!
            times[n] = (times[n] ?: 0) + 1
        }
        val episodes = numbered
            .filter { times[it.number!!] == 1 && it.number in range.first..range.last }
            .map { it.copy(number = it.number!! - range.first + 1) }
        return if (episodes.isNotEmpty()) Line(line.name, episodes) else null
    }

    fun matchRecord(item: MediaItem, raw: RawVod, hints: WorkHints = WorkHints()): RecordMatch? {
        val vodName = raw.vodName?.takeIf { it.isNotEmpty() } ?: return null
        val typeName = raw.typeName ?: ""
        if (NOT_FEATURE_RE.containsMatchIn(vodName) || NOT_FEATURE_RE.containsMatchIn(typeName) || Adult.shelf(typeName)) return null
        val year = Regex("^\\d+").find(raw.vodYear?.trim() ?: "")?.value?.toIntOrNull()
        val type = classifySourceType(typeName)
        val wantedCountries = countries(item.region)
        val sourceCountries = countries(raw.vodArea)
        if (wantedCountries.isNotEmpty() && sourceCountries.isNotEmpty() && wantedCountries.none { it in sourceCountries }) return null
        val plain = LANGUAGE_RE.replace(squash(vodName), "")
        val candidates = ArrayList<String>(2).apply {
            add(vodName)
            if (year != null && year > 1800 && plain.endsWith(year.toString())) {
                add(plain.substring(0, plain.length - 4))
            }
        }
        val keys = candidates.map { titleKey(it) }.filter { it.base.isNotEmpty() }
        fun named(title: String): Boolean {
            val wanted = titleKey(title)
            return keys.any { it.base == wanted.base && it.season == wanted.season }
        }
        val aliases = hints.aliases ?: emptyList()

        val range = aliases.mapNotNull { episodeRange(it) }.firstOrNull { named(it.name) }
        val rangeYearInvalid = item.year != null && year != null && range != null &&
            (if (range.first == 1) year != item.year else year > item.year)
        if (range != null && type == item.type && !rangeYearInvalid) {
            val byTotal = hints.totalEpisodes?.let { range.first + it - 1 } ?: 0
            val last = max(range.last, byTotal)
            return RecordMatch(range = range.copy(last = last))
        }

        if (named(item.title)) {
            if (item.year != null && year != null && item.year != year) {
                return if (abs(item.year - year) == 1 && type == item.type) RecordMatch(weak = true) else null
            }
            if (type != item.type && hints.single != true && (item.type == MediaType.TV || item.type == MediaType.ANIME)) {
                if ("剧场版" in typeName && "剧场版" !in item.title) return null
                if (type == null && year != null) return RecordMatch(requiresEpisodes = true)
                return RecordMatch(weak = true, requiresEpisodes = true)
            }
            if (type != null && type != item.type) {
                val sameYear = item.year != null && year != null && item.year == year
                val allowed = when (item.type) {
                    MediaType.DOC -> setOf(MediaType.VARIETY, MediaType.TV, MediaType.MOVIE)
                    MediaType.VARIETY -> setOf(MediaType.DOC)
                    else -> emptySet()
                }
                if (!sameYear || type !in allowed) return null
            }
            if (type == null && year == null) return null
            return RecordMatch()
        }

        val aliasMatch = aliases.any { episodeRange(it) == null && named(REGION_NOTE_RE.replace(it, "")) }
        return if (aliasMatch && item.year != null && item.year == year && type == item.type) {
            RecordMatch(weak = true)
        } else null
    }

    fun searchTerms(title: String): List<String> {
        val whole = INVISIBLE_RE.replace(title, "").trim()
        val seasonless = SEARCH_SEASON_RE.replace(whole, "").trim()
        val chunks = seasonless.split(SEARCH_CHUNK_RE).filter { it.isNotEmpty() }
        val longest = chunks.fold("") { best, chunk -> if (chunk.length > best.length) chunk else best }
        val distinctive = if (CJK_CHAR_RE.containsMatchIn(longest)) longest.length >= 2 else longest.length >= 4
        return buildList {
            if (distinctive) add(longest)
            if (seasonless.isNotEmpty()) add(seasonless)
            if (whole.isNotEmpty()) add(whole)
        }.distinct()
    }

    fun workTerms(title: String, aliases: List<String> = emptyList()): List<String> {
        val serials = aliases.mapNotNull { episodeRange(it)?.name }
        val others = aliases
            .filter { episodeRange(it) == null && CJK_CHAR_RE.containsMatchIn(it) }
            .map { REGION_NOTE_RE.replace(it, "") }
            .take(2)
        return (searchTerms(title) + serials.flatMap { searchTerms(it) } + others.mapNotNull { searchTerms(it).firstOrNull() }).distinct()
    }

    private val explicitEpisode = Regex("""(?i)^(?:(?:第)?\d+(?:集|话|回)(?:已?完结|大结局|完)?|(?:EP|E)\d+)$""")

    fun matchedLines(match: RecordMatch, lines: List<Line>, totalEpisodes: Int?): List<Line> {
        match.range?.let { range -> return lines.mapNotNull { runOf(it, range) } }
        if (!match.requiresEpisodes) return lines
        return lines.mapNotNull { line ->
            if (!match.weak && line.episodes.size > 1) return@mapNotNull line
            val episodes = line.episodes.filter { episode ->
                hasEpisodeNumber(episode, line.episodes.size) && (totalEpisodes == null || episode.number!! <= totalEpisodes) &&
                    "剧场版" !in episode.title
            }
            if (episodes.isEmpty() || episodes.map { it.number }.toSet().size != episodes.size) null else line.copy(episodes = episodes)
        }
    }

    private fun hasEpisodeNumber(episode: Episode, entries: Int): Boolean {
        val n = episode.number ?: return false
        return n in 1..10000 && (n <= entries * 3 + 10 || explicitEpisode.matches(episode.title))
    }

    fun parseLines(from: String, value: String, base: URI? = null): List<Line> {
        val names = from.split("$$$")
        val blobs = value.split("$$$")
        val out = ArrayList<Line>()
        for (idx in blobs.indices) {
            val name = names.getOrNull(idx) ?: "线路 ${idx + 1}"
            if (base == null && name.contains("yun", ignoreCase = true)) continue
            val episodes = ArrayList<Episode>()
            for (entry in blobs[idx].split('#')) {
                val sep = entry.indexOf('$')
                val title = if (sep >= 0) entry.substring(0, sep).trim() else ""
                val raw = (if (sep >= 0) entry.substring(sep + 1) else entry).trim().replace("&amp;", "&")
                if (raw.isBlank()) continue
                val full = if (raw.startsWith("//") && base == null) "https:$raw" else raw
                val uri = try { base?.resolve(full) ?: URI(full) } catch (_: Exception) { continue }
                val scheme = uri.scheme?.lowercase(Locale.US)
                if (scheme != "https" && scheme != "http") continue
                val path = uri.rawPath ?: ""
                val format = when {
                    path.endsWith(".m3u8", ignoreCase = true) -> "hls"
                    path.endsWith(".mp4", ignoreCase = true) -> "mp4"
                    else -> continue
                }
                if (title.isNotEmpty() && EP_TRAILER_RE.containsMatchIn(title)) continue
                val numMatch = EP_NUM_CN_RE.matchEntire(title) ?: EP_NUM_EN_RE.matchEntire(title)
                val number = numMatch?.groupValues?.get(1)?.toIntOrNull()
                episodes.add(Episode(title, uri.toString(), format, number))
            }
            if (episodes.isEmpty()) continue
            val numbered = episodes.all { hasEpisodeNumber(it, episodes.size) }
            if (!numbered) {
                out.add(Line(name, episodes))
                continue
            }
            val mirrors = ArrayList<LinkedHashMap<Int, Episode>>()
            val seen = HashSet<String>()
            for (episode in episodes) {
                if (!seen.add("${episode.number}:${episode.url}")) continue
                val mirror = mirrors.firstOrNull { !it.containsKey(episode.number!!) }
                if (mirror != null) mirror[episode.number!!] = episode else mirrors.add(linkedMapOf(episode.number!! to episode))
            }
            out.addAll(mirrors.map { Line(name, it.values.toList()) })
        }
        return out
    }

    private val TVBOX_CLOUD_PREFIX_RE = Regex("^(?:[QUABM]\\s+|(?:UC|115|123|夸克|阿里|百度|天翼|迅雷)\\s*[:：\\-|┃/]?\\s*|[【\\[（(][^】\\]）)]{1,18}[】\\]）)]\\s*)+", RegexOption.IGNORE_CASE)
    private val TVBOX_CLOUD_SUFFIX_RE = Regex("\\s*(?:[（(\\[【]?\\s*(?:19|20)\\d{2}\\s*[）)\\]】]?|(?:4K|2160[Pp]|1080[Pp]|720[Pp]|HDR\\S*|DV|杜比\\S*|高码率?|原盘|蓝光|单集\\S+|国语\\S*|粤语\\S*|中字\\S*|双语\\S*|全\\s*\\d+\\s*集|更新至\\S+|已?完结|HD中字|HD国语|BD\\S*)).*$", RegexOption.IGNORE_CASE)
    private val TVBOX_CLOUD_YEAR_RE = Regex("[（(\\[【\\s.]((?:19|20)\\d{2})(?:[）)\\]】\\s.]|$)")

    fun stripTvBoxCloudTitleNoise(raw: String): String {
        var s = raw.trim()
        if (s.isEmpty()) return ""
        s = TVBOX_CLOUD_PREFIX_RE.replace(s, "").trim()
        s = TVBOX_CLOUD_SUFFIX_RE.replace(s, "").trim()
        return s.trimEnd('-', '_', '.', '/', '|', '┃', ' ')
    }

    fun matchTvBoxTitleLoose(item: MediaItem, raw: RawVod, hints: WorkHints = WorkHints()): RecordMatch? {
        val strict = matchRecord(item, raw, hints)
        if (strict != null) return strict
        val vodName = raw.vodName?.takeIf { it.isNotEmpty() } ?: return null
        val typeName = raw.typeName ?: ""
        if (NOT_FEATURE_RE.containsMatchIn(vodName) || NOT_FEATURE_RE.containsMatchIn(typeName) || Adult.shelf(typeName)) return null
        if (("剧场版" in vodName || "剧场版" in typeName) && "剧场版" !in item.title) return null

        val cleanedName = stripTvBoxCloudTitleNoise(vodName)
        val inferredYear = Regex("^\\d+").find(raw.vodYear?.trim() ?: "")?.value?.toIntOrNull()
            ?: TVBOX_CLOUD_YEAR_RE.find(vodName)?.groupValues?.get(1)?.toIntOrNull()
        if (cleanedName.isNotEmpty() && cleanedName != vodName) {
            val cleanedRaw = raw.copy(
                vodName = cleanedName,
                vodYear = raw.vodYear?.takeIf { it.isNotBlank() } ?: inferredYear?.toString(),
            )
            matchRecord(item, cleanedRaw, hints)?.let { return it }
        }

        val year = inferredYear
        val type = classifySourceType(typeName)
        if (item.year != null && year != null && abs(item.year - year) > 1) return null
        // Exact names, including cleaned cloud listings, were checked above. A
        // loose alias cannot override a conflicting year or category.
        if (type != item.type && (type != null || year != null)) return null
        val wantedCountries = countries(item.region)
        val sourceCountries = countries(raw.vodArea)
        if (wantedCountries.isNotEmpty() && sourceCountries.isNotEmpty() && wantedCountries.none { it in sourceCountries }) return null

        val effectiveName = cleanedName.ifEmpty { vodName }
        val key = titleKey(effectiveName)
        if (key.base.isEmpty()) return null
        fun named(title: String): Boolean {
            val wanted = titleKey(title)
            return key.base == wanted.base && key.season == wanted.season
        }
        if (named(item.title)) return RecordMatch(weak = true)
        val aliases = hints.aliases ?: emptyList()
        if (aliases.any { episodeRange(it) == null && named(REGION_NOTE_RE.replace(it, "")) }) return RecordMatch(weak = true)
        return null
    }

    fun extractTvBoxEpisodeNumber(title: String): Int? {
        val raw = title.trim()
        if (raw.isEmpty()) return null
        val strict = EP_NUM_CN_RE.matchEntire(raw) ?: EP_NUM_EN_RE.matchEntire(raw)
        strict?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it in 1..9999 }?.let { return it }

        val file = Regex("\\.(?:mp4|mkv|avi|ts|flv|mov|wmv|rmvb|webm|m3u8|iso|mp3)(?:\\s*[【\\[(（].*)?$", RegexOption.IGNORE_CASE)
        val isFile = file.containsMatchIn(raw)
        var cleaned = Regex("[【\\[(（]\\s*\\d+(?:\\.\\d+)?\\s*[KMGT]i?B?\\s*[】\\])）]", RegexOption.IGNORE_CASE).replace(raw, "").trim()
        cleaned = file.replace(cleaned, "").trim()
        cleaned = TVBOX_EXT_RE.replace(cleaned, "").trim()
        if (isFile || Regex("[2-8]K|\\d{3,4}P|HDR|高码率|蓝光|原盘", RegexOption.IGNORE_CASE).containsMatchIn(cleaned)) {
            val tag = Regex("[【\\[(（][^】\\])）]*[】\\])）]\\s*$")
            while (tag.containsMatchIn(cleaned)) cleaned = tag.replace(cleaned, "").trim()
            cleaned = Regex("[\\s._~\\-]+(?:[2-8]K|2160P|1080P|720P|HDR\\w*|DV|\\d{2,3}FPS|高码率?|蓝光|原盘)(?=[\\s._~\\-]|$).*$", RegexOption.IGNORE_CASE).replace(cleaned, "").trim()
        }
        EP_NUM_CN_RE.matchEntire(cleaned)?.groupValues?.get(1)?.toIntOrNull()?.takeIf {
            (isFile || cleaned != raw) && it in 1..9999 && it !in 1900..2099 && it !in TVBOX_RES_NUMS
        }?.let { return it }
        TVBOX_SXXEXX_RE.find(cleaned)?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it in 1..9999 }?.let { return it }
        TVBOX_CN_EP_RE.find(cleaned)?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it in 1..9999 }?.let { return it }
        TVBOX_EP_TOKEN_RE.find(cleaned)?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it in 1..9999 }?.let { return it }
        val tail = TVBOX_TRAILING_NUM_RE.find(cleaned)?.groupValues?.get(1)?.toIntOrNull()
        if (tail != null && tail in 1..9999 && tail !in 1900..2099 && tail !in TVBOX_RES_NUMS) {
            return tail
        }
        return null
    }

    fun classifyCloudDrive(label: String): CloudDriveProvider? = CloudDriveRules.provider(label)

    fun tvBoxPlayLineScore(flag: String, loggedIn: Set<CloudDriveProvider>): Int {
        val drive = classifyCloudDrive(flag) ?: return 2 // Direct-play / non-cloud line
        return if (drive in loggedIn) 3 else 0
    }

    fun tvBoxPlayLineScore(line: Line, loggedIn: Set<CloudDriveProvider>, cloudOnly: Boolean = false): Int =
        CloudDriveRules.lineScore(line.name, line.episodes.map { it.tvBoxRawId ?: it.url }, loggedIn, cloudOnly)

    internal fun tvBoxStreamFormat(url: String, playFlag: String?): String {
        if (url.contains(".m3u8", ignoreCase = true) || url.contains("/hls/", ignoreCase = true)) return "hls"
        if (playFlag?.contains("m3u8", ignoreCase = true) == true) {
            val uri = runCatching { URI(url) }.getOrNull()
            if (uri != null && uri.path == "/proxy" && uri.host in setOf("127.0.0.1", "localhost")) return "hls"
        }
        return "mp4"
    }

    fun parseTvBoxLines(
        siteKey: String,
        playFrom: String,
        playUrl: String,
        loggedInDrives: Set<CloudDriveProvider>? = null,
        cloudOnly: Boolean = false,
    ): List<Line> {
        val parsed = TvBoxSpiderRuntime.parsePlayLines(playFrom, playUrl)
            .withIndex()
            .filter { (_, line) ->
                loggedInDrives == null || CloudDriveRules.lineAllowed(
                    line.flag,
                    line.episodes.map { it.url },
                    loggedInDrives,
                    cloudOnly,
                )
            }
            .sortedByDescending { (idx, line) ->
                val score = if (loggedInDrives == null) tvBoxPlayLineScore(line.flag, emptySet())
                else CloudDriveRules.lineScore(line.flag, line.episodes.map { it.url }, loggedInDrives, cloudOnly)
                score * 1000 - idx
            }
            .map { it.value }
        val out = ArrayList<Line>()
        for (line in parsed) {
            val episodes = ArrayList<Episode>()
            for (ep in line.episodes) {
                val title = ep.name.trim()
                val rawId = ep.url.trim()
                if (rawId.isEmpty()) continue
                if (title.isNotEmpty() && EP_TRAILER_RE.containsMatchIn(title)) continue
                val number = extractTvBoxEpisodeNumber(title)
                episodes.add(
                    Episode(
                        title = title,
                        url = rawId,
                        format = "tvbox",
                        number = number,
                        tvBoxSiteKey = siteKey,
                        tvBoxPlayFlag = line.flag,
                        tvBoxRawId = rawId,
                    )
                )
            }
            if (episodes.isEmpty()) continue
            val numbered = episodes.all { hasEpisodeNumber(it, episodes.size) }
            if (!numbered) {
                out.add(Line(line.flag, episodes))
                continue
            }
            val mirrors = ArrayList<LinkedHashMap<Int, Episode>>()
            val seen = HashSet<String>()
            for (episode in episodes) {
                if (!seen.add("${episode.number}:${episode.url}")) continue
                val mirror = mirrors.firstOrNull { !it.containsKey(episode.number!!) }
                if (mirror != null) mirror[episode.number!!] = episode else mirrors.add(linkedMapOf(episode.number!! to episode))
            }
            out.addAll(mirrors.map { Line(line.flag, it.values.toList()) })
        }
        return out
    }

    fun numbering(line: Line): Numbering {
        val numbers = line.episodes.map { it.number }
        val nonNull = numbers.filterNotNull()
        val numeric = numbers.isNotEmpty() &&
            nonNull.size == numbers.size &&
            line.episodes.all { hasEpisodeNumber(it, numbers.size) } &&
            nonNull.toHashSet().size == numbers.size
        val byNumber = LinkedHashMap<Int, Episode>(line.episodes.size)
        for (i in line.episodes.indices) {
            val ep = line.episodes[i]
            val key = if (numeric) ep.number!! else i + 1
            byNumber[key] = ep
        }
        val titles = line.episodes.map { it.title }
        val titled = !numeric &&
            titles.toHashSet().size == titles.size &&
            titles.all { it.isNotEmpty() && !COUNTER_RE.matches(it) }
        val count = byNumber.keys.maxOrNull() ?: 0
        return Numbering(byNumber, numeric, titled, count)
    }

    fun issueKey(title: String): Issue {
        val bare = ISSUE_BARE_RE.replace(title, "")
        val date = ISSUE_DATE_RE.find(bare)?.groupValues?.get(1)
        return if (date != null) {
            Issue(date, ISSUE_PREFIX_RE.replace(bare.replace(date, ""), ""))
        } else {
            Issue(null, bare)
        }
    }

    fun sameIssue(wanted: Episode, reference: Line, other: Line): Episode? {
        val index = reference.episodes.indexOfFirst { it === wanted || it == wanted }
        if (index < 0) return null
        val mine = reference.episodes.map { issueKey(it.title) }
        val theirs = other.episodes.map { issueKey(it.title) }
        val key = mine[index]

        fun once(list: List<Issue>, test: (Issue) -> Boolean): Int? {
            var hit: Int? = null
            for (i in list.indices) {
                if (test(list[i])) {
                    if (hit != null) return null
                    hit = i
                }
            }
            return hit
        }

        fun pair(test: (Issue) -> Boolean): Int? =
            if (once(mine, test) == index) once(theirs, test) else null

        val named = key.rest.length >= 2
        var hit: Int? = null
        if (key.date != null || named) {
            hit = pair { it.date == key.date && it.rest == key.rest }
        }
        if (hit == null && key.date != null) {
            val candidate = pair { it.date == key.date }
            if (candidate != null && (theirs[candidate].rest.contains(key.rest) || key.rest.contains(theirs[candidate].rest))) {
                hit = candidate
            }
        }
        if (hit == null && named) {
            val candidate = pair { it.rest == key.rest }
            if (candidate != null && !(theirs[candidate].date != null && key.date != null)) {
                hit = candidate
            }
        }
        return hit?.let { other.episodes[it] }
    }

    fun manifestVariants(text: String, baseUrl: String): List<ManifestVariant> {
        val lines = text.split(Regex("\\r?\\n")).map { it.trim() }
        val out = ArrayList<ManifestVariant>()
        for (i in 0 until lines.size - 1) {
            val line = lines[i]
            val next = lines[i + 1]
            if (!line.startsWith("#EXT-X-STREAM-INF:") || next.isEmpty() || next.startsWith("#")) continue
            val resolved = try {
                PublicNetwork.resolveUrl(baseUrl, next)
            } catch (_: Exception) {
                continue
            }
            val scheme = try {
                URI(resolved).scheme?.lowercase(Locale.US)
            } catch (_: Exception) {
                null
            }
            if (scheme != "http" && scheme != "https") continue
            val size = VARIANT_RES_RE.find(line)
            val quality = size?.let {
                val w = it.groupValues[1].toIntOrNull() ?: 0
                val h = it.groupValues[2].toIntOrNull() ?: 0
                Quality.forPicture(w, h)
            }
            val bw = VARIANT_BW_RE.find(line)?.groupValues?.get(1)?.toIntOrNull() ?: 0
            out.add(ManifestVariant(resolved, quality, bw, hlsAttributes(line)["AUDIO"]))
        }
        return out
    }

    fun referenceLine(lines: List<Line>): Line? {
        val reliable = lines.filter { val n = numbering(it); n.numeric || n.titled }
        val pool = if (reliable.isNotEmpty()) reliable else lines
        var best: Line? = null
        var bestCount = -1
        for (line in pool) {
            val c = numbering(line).count
            if (best == null || c > bestCount) {
                best = line
                bestCount = c
            }
        }
        return best
    }

    private fun catalogueVotes(candidates: List<Candidate>): Pair<Int?, Boolean> {
        val perSource = candidates.groupBy { it.source.key }.mapNotNull { (_, entries) ->
            entries.flatMap { it.lines }.map(::numbering).filter { it.numeric }.maxOfOrNull { it.count }
        }
        val winner = perSource.groupingBy { it }.eachCount().entries.sortedWith(
            compareByDescending<Map.Entry<Int, Int>> { it.value }.thenByDescending { it.key },
        ).firstOrNull()
        return winner?.key to (winner != null && winner.value >= 2 && winner.value * 2 > perSource.size)
    }

    fun catalogueReference(candidates: List<Candidate>): Line? {
        val exact = candidates.filter { !it.weak }.ifEmpty { candidates }
        val numeric = exact.flatMap { it.lines }.filter { numbering(it).numeric }
        val file = Regex("\\.(?:mp4|mkv|avi|ts|flv|mov|wmv|rmvb|webm|m3u8|iso|mp3)(?:\\s*[【\\[(（].*)?$", RegexOption.IGNORE_CASE)
        val named = exact.filter { !it.metadataMissing }.ifEmpty { exact }.flatMap { it.lines }
            .filter { line -> numbering(line).titled && line.episodes.count { file.containsMatchIn(it.title) } * 2 < line.episodes.size }
            .maxByOrNull { it.episodes.size }
        if (numeric.isNotEmpty()) {
            val (count, majority) = catalogueVotes(exact)
            val consensus = if (majority) numeric.filter { numbering(it).count == count } else numeric
            val preferred = consensus.sortedWith(compareBy<Line> { line -> if (line.episodes.any { file.containsMatchIn(it.title) }) 1 else 0 }
                .thenByDescending { numbering(it).count }).firstOrNull()
            return if (named != null && named.episodes.size > (preferred?.let { numbering(it).count } ?: 0)) named else preferred
        }
        val verified = exact.filter { !it.metadataMissing }.ifEmpty { exact }
        val lines = verified.flatMap { it.lines }
        val titled = lines.filter { line -> numbering(line).titled && line.episodes.count { file.containsMatchIn(it.title) } * 2 < line.episodes.size }
        return titled.ifEmpty { lines }.maxByOrNull { it.episodes.size }
    }

    fun catalogueNumbers(candidates: List<Candidate>, totalEpisodes: Int? = null, pending: Boolean = false): List<Int> {
        val (count, majority) = catalogueVotes(candidates)
        val sources = LinkedHashMap<Int, MutableSet<String>>()
        val clean = HashSet<Int>()
        for (candidate in candidates) for (line in candidate.lines) {
            val numbered = line.episodes.filter { hasEpisodeNumber(it, line.episodes.size) }.groupBy { it.number!! }
            for ((number, entries) in numbered) {
                if (entries.size != 1 || totalEpisodes != null && number > totalEpisodes) continue
                sources.getOrPut(number) { linkedSetOf() }.add(candidate.source.key)
                if (EP_NUM_CN_RE.matches(entries[0].title) || EP_NUM_EN_RE.matches(entries[0].title)) clean.add(number)
            }
        }
        val confirmedCount = if (majority) count else clean.maxOrNull()
        return sources.filter { (number, keys) -> number in clean || keys.size >= 2 ||
            (confirmedCount?.let { number <= it } ?: !pending) }.keys.sorted()
    }

    fun alignRun(found: List<Candidate>): List<Candidate> {
        val run = found.mapNotNull { it.run }.maxOrNull() ?: 0
        if (run <= 0) return found
        return found.mapNotNull { c ->
            if (c.run != null) c
            else {
                val cut = c.lines.mapNotNull { runOf(it, EpisodeRange("", 1, run)) }
                if (cut.isNotEmpty()) c.copy(lines = cut) else null
            }
        }
    }

    fun rankAligned(aligned: List<Candidate>): List<Candidate> {
        val pool = if (aligned.any { !it.weak }) aligned.filter { !it.weak || it.categoryFallback } else aligned
        return pool.sortedWith(compareBy<Candidate> { it.weak }.thenBy { it.dubbed }.thenByDescending { it.source.priority })
    }

    fun rank(found: List<Candidate>): List<Candidate> = rankAligned(alignRun(found))
}

fun interface CatalogueFetcher {
    suspend fun getJson(url: String, timeoutMs: Int): String
}

private fun playbackLineKey(source: String, name: String) = source + "/line/" +
    MessageDigest.getInstance("SHA-256").digest(name.toByteArray(Charsets.UTF_8)).toHexString().take(24)

class PlaybackService(
    private val loadDefaultRules: suspend () -> SourceRules,
    private val warmCache: WarmMediaCache,
    private val catalogueFetcher: CatalogueFetcher? = null,
    private val searchGraceMs: Long = 1_200L,
    private val requeryDelayMs: Long = 1_000L,
    private val firstSegmentGraceMs: Long = 3_000L,
    private val betterPictureMs: Long = 1_500L,
    private val turnMs: Long = 2_500L,
    private val mediaFetcher: MediaFetcher? = null,
    private val health: SourceHealthStore? = null,
    private val alignment: AlignmentConfig? = null,
    private val catalogueTimeoutMs: Int = 9000,
    private val catalogueClock: () -> Long = System::currentTimeMillis,
    private val customRoutes: CustomRouteResolver? = null,
    private val weakSearchGraceMs: Long = 2_500L,
    private val onFailureLog: (String, String, Long) -> Unit = { _, _, _ -> },
) {
    private data class CandidateSearch(
        val items: List<Candidate>,
        val defaultRulesError: DefaultSourcesUnavailable? = null,
        val pending: Boolean = false,
        val version: Long = -1L,
    )
    private data class CachedCandidates(val value: CandidateSearch, val expires: Long, val reused: Boolean)
    private data class CachedPlayback(val value: CompletableDeferred<Playback>, val expires: Long)
    private data class SelectionIntent(val intent: Long, val key: String)
    private data class FailureState(val count: Int, val until: Long, val since: Long)
    private data class Attempt(
        val source: PlaySource,
        val line: Line,
        val target: Episode,
        val chapterSeriesKey: String?,
        val defaultRules: SourceRules?,
    ) {
        val candidateId: String by lazy {
            val identity = source.key + "\n" + target.url + (target.tvBoxPlayFlag?.let { "\n$it" } ?: "")
            MessageDigest.getInstance("SHA-256").digest(identity.toByteArray(Charsets.UTF_8)).toHexString()
        }
        val lineKey: String by lazy {
            playbackLineKey(source.key, line.name)
        }
    }
    private val Attempt.drpy: Boolean get() = source.api == BUNDLED_DRPY_JS_API || routeIdOf(source.key) == BUILTIN_DRPY_ID
    private class AlignmentMismatch : IllegalStateException(Copy.Extra.LINE_SWITCH_FAILED)
    private class Reached(
        val playback: Playback,
        val whole: CompletableDeferred<Unit>,
        val shown: Quality?,
        val margin: () -> Double? = { null },
        val received: () -> Long,
    )

    private val lock = Any()
    private val cache = LinkedHashMap<String, CachedCandidates>(32, 0.75f, true)
    private class CatalogueLookup(private val previous: CandidateSearch?) {
        val preview = CompletableDeferred<CandidateSearch>()
        val first = CompletableDeferred<CandidateSearch>()
        val complete = CompletableDeferred<CandidateSearch>()

        @Volatile var reused = false
            private set

        // A directory timeout does not invalidate the media behind a recently listed row.
        // Only queried sites qualify. Normal resolution still checks the actual stream.
        fun onTimeout(key: String, error: Throwable, source: PlaySource? = null): List<Candidate>? {
            if (error !is TimeoutCancellationException && error !is java.net.SocketTimeoutException) return null
            val rows = previous?.items?.filter { it.source.key == key && (source == null || it.source == source) }
            if (rows.isNullOrEmpty()) return null
            reused = true
            return rows
        }
    }

    private val inflight = HashMap<String, CatalogueLookup>()
    private val resolved = LinkedHashMap<String, CachedPlayback>(32, 0.75f, true)
    private val failures = HashMap<String, FailureState>()
    private val selected = LinkedHashMap<String, String>(64, 0.75f, true)
    private val selectedLines = LinkedHashMap<String, String>(64, 0.75f, true)
    private val confirmedLines = LinkedHashMap<String, String>(64, 0.75f, true)
    private val preferred = LinkedHashMap<String, String>(64, 0.75f, true)
    private val preferenceRevisions = LinkedHashMap<String, Long>(64, 0.75f, true)
    private val manualIntents = HashMap<String, Long>()
    private val selectionIntents = LinkedHashMap<String, SelectionIntent>(64, 0.75f, true)
    private var revisionClock = 0L
    private val winners = LinkedHashMap<String, String>(64, 0.75f, true)
    private val episodeCatalogues = LinkedHashMap<String, Availability>(128, 0.75f, true)
    private val behind = HashMap<String, Long>()
    // Leave capacity for parallel catalogue searches even when high-priority sources stall.
    private val searchLimiter = Semaphore(12)
    private val customSearchLimiter = Semaphore(12)
    private val probeScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val searchScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    var routeVersion: Long = 0L
        private set

    fun invalidateCaches() {
        synchronized(lock) {
            routeVersion++
            cache.clear()
            inflight.clear()
            resolved.clear()
            failures.clear()
            selected.clear()
            selectedLines.clear()
            confirmedLines.clear()
            preferred.clear()
            preferenceRevisions.clear()
            manualIntents.clear()
            selectionIntents.clear()
            winners.clear()
            episodeCatalogues.clear()
            behind.clear()
        }
    }

    fun knownAvailability(itemId: String): Availability? = synchronized(lock) { episodeCatalogues[itemId] }

    private fun workKey(item: MediaItem, hints: WorkHints, version: Long = routeVersion): String = listOf(
        "v$version", item.id, item.title, item.year?.toString().orEmpty(), item.type.wire, item.region.orEmpty(),
        hints.single?.toString().orEmpty(), hints.totalEpisodes?.toString().orEmpty(),
        *(hints.aliases?.toTypedArray() ?: emptyArray()),
    ).joinToString("|")

    private suspend fun <T> withCurrentRoutes(operation: suspend (Long) -> T): T {
        while (true) {
            val version = routeVersion
            val result = runCatching { operation(version) }
            currentCoroutineContext().ensureActive()
            if (version == routeVersion || result.exceptionOrNull() is CancellationException) return result.getOrThrow()
        }
    }

    private fun forgetPreparedLocked(work: String) {
        val iterator = resolved.keys.iterator()
        while (iterator.hasNext()) if (iterator.next().startsWith("v$routeVersion|$work|")) iterator.remove()
    }

    private fun trimRevisionsLocked() {
        while (preferenceRevisions.size > 512) {
            val old = preferenceRevisions.keys.first()
            preferenceRevisions.remove(old)
            manualIntents.remove(old)
            forgetPreparedLocked(old)
        }
    }

    private fun revisionLocked(work: String): Long {
        val value = preferenceRevisions[work] ?: ++revisionClock
        preferenceRevisions[work] = value
        trimRevisionsLocked()
        return value
    }

    private fun preferLocked(work: String, source: String?) {
        confirmedLines.remove(work)
        if (source != null && !preferred.containsKey(work) && preferred.size >= 256) {
            val old = preferred.keys.first()
            preferred.remove(old)
            preferenceRevisions[old] = ++revisionClock
            forgetPreparedLocked(old)
        }
        if (source == null) preferred.remove(work) else preferred[work] = source
        preferenceRevisions[work] = ++revisionClock
        trimRevisionsLocked()
        forgetPreparedLocked(work)
        val iterator = selected.keys.iterator()
        while (iterator.hasNext()) if (iterator.next().startsWith("$work:")) iterator.remove()
        val lineIterator = selectedLines.keys.iterator()
        while (lineIterator.hasNext()) if (lineIterator.next().startsWith("$work:")) lineIterator.remove()
    }

    suspend fun prepareItem(item: MediaItem, episode: Int, hints: WorkHints = WorkHints(), resume: Boolean = false, episodeKey: String? = null): MediaItem = withCurrentRoutes {
        require(episode in 1..10000) { Copy.Extra.INVALID_INPUT }
        var prepared = availability(item, hints, candidates(item, hints, complete = false)).applyTo(item)
        fun carriesRequestedEpisode(value: MediaItem) = if (episodeKey != null) {
            value.episodeKeys?.contains(episodeKey) == true
        } else Rules.episodeToPlay(value, episode) == episode
        if (!carriesRequestedEpisode(prepared)) {
            val search = candidates(item, hints, complete = true)
            prepared = availability(item, hints, search).applyTo(item)
            if ((resume || episodeKey != null) && !carriesRequestedEpisode(prepared)) search.defaultRulesError?.let { throw it }
        }
        if (!resume && episodeKey != null && prepared.episodeKeys?.contains(episodeKey) != true) throw IllegalStateException(Copy.Extra.NO_EPISODE)
        // Catalogue presence for the work is insufficient when this episode is
        // missing, especially for series that are still being released.
        attempts(prepared, if (resume || episodeKey != null) Rules.episodeToPlay(prepared, episode, episodeKey) else episode, hints)
        prepared
    }

    suspend fun availability(item: MediaItem, hints: WorkHints = WorkHints(), complete: Boolean = false): Availability =
        withCurrentRoutes { availability(item, hints, candidates(item, hints, complete, preview = true)) }

    private fun referenceCatalogue(candidates: List<Candidate>): Line? {
        return PlaybackMatchers.catalogueReference(candidates)
    }

    private fun availability(item: MediaItem, hints: WorkHints, search: CandidateSearch): Availability {
        val single = hints.single ?: (item.type == MediaType.MOVIE)
        val candidates = search.items
        val line = referenceCatalogue(candidates)
            ?: throw IllegalStateException(Copy.Extra.SOURCE_UNAVAILABLE)
        val plan = PlaybackMatchers.numbering(line)
        val result = if (single) Availability()
        else if (plan.numeric) {
            val numbers = PlaybackMatchers.catalogueNumbers(candidates, hints.totalEpisodes, search.pending)
            val count = numbers.maxOrNull() ?: 0
            Availability(episodes = count.takeIf { it > 0 }, episodeNumbers = numbers.takeIf { it.size < count })
        } else {
            Availability(episodes = plan.count.takeIf { it > 0 }, episodeTitles = if (plan.titled) line.episodes.map { it.title } else null,
                episodeKeys = line.positionalKeys)
        }
        synchronized(lock) {
            if (search.version == routeVersion) {
                if (episodeCatalogues.size >= 512 && !episodeCatalogues.containsKey(item.id)) {
                    episodeCatalogues.keys.firstOrNull()?.let { episodeCatalogues.remove(it) }
                }
                episodeCatalogues[item.id] = result
            }
        }
        return result
    }

    suspend fun resolve(
        item: MediaItem,
        episode: Int,
        quality: Quality? = null,
        retry: Boolean = false,
        hints: WorkHints = WorkHints(),
        from: String? = null,
        retryFailureKind: FailureKind? = null,
        switchingFrom: Playback? = null,
        userRetry: Boolean = false,
        failedCandidates: Set<String> = emptySet(),
        automatic: Boolean = false,
    ): Playback = withCurrentRoutes { version ->
        resolveAtVersion(version, item, episode, quality, retry, hints, from, retryFailureKind, switchingFrom, userRetry, failedCandidates, automatic)
    }

    private suspend fun resolveAtVersion(
        version: Long,
        item: MediaItem,
        episode: Int,
        quality: Quality?,
        retry: Boolean,
        hints: WorkHints,
        from: String?,
        retryFailureKind: FailureKind?,
        switchingFrom: Playback?,
        userRetry: Boolean,
        failedCandidates: Set<String>,
        automatic: Boolean,
    ): Playback {
        require(episode in 1..10000) { "集数无效" }
        suspend fun nextVersion(): Playback = resolve(item, episode, quality, retry, hints, from, retryFailureKind, switchingFrom, userRetry, failedCandidates, automatic)
        val setup = synchronized(lock) {
            if (version != routeVersion) null else
                revisionLocked(item.id) to if (from != null || automatic) (++revisionClock).also { manualIntents[item.id] = it } else null
        }
        if (setup == null) return nextVersion()
        val (revision, intent) = setup
        val key = "${workKey(item, hints, version)}|${item.episodeKey(episode) ?: episode}|${quality?.label ?: ""}|$revision"
        val selectionKey = "${item.id}:${item.episodeKey(episode) ?: episode}"
        var selectionIntent = 0L
        val deferred = CompletableDeferred<Playback>()
        var staleRoute = false
        val known = synchronized(lock) {
            if (version != routeVersion) {
                staleRoute = true
                null
            } else {
                val cached = resolved[key]
                if (switchingFrom == null && !retry && !userRetry && intent == null && cached != null && cached.expires > System.currentTimeMillis() && selectionIntents[selectionKey]?.key == key) {
                    cached.value
                } else {
                    selectionIntent = ++revisionClock
                    selectionIntents[selectionKey] = SelectionIntent(selectionIntent, key)
                    while (selectionIntents.size > 512) selectionIntents.remove(selectionIntents.keys.first())
                    resolved.remove(key)
                    while (resolved.size >= 64) {
                        val oldest = resolved.keys.firstOrNull() ?: break
                        resolved.remove(oldest)
                    }
                    resolved[key] = CachedPlayback(deferred, System.currentTimeMillis() + RESOLVED_MS)
                    null
                }
            }
        }
        if (staleRoute) return nextVersion()
        if (known != null) {
            try {
                val cached = known.await()
                if (cached.sourceKey?.let { health?.rankFor(it, item.id)?.cooled } != true) return cached
                synchronized(lock) { if (resolved[key]?.value === known) resolved.remove(key) }
                return nextVersion()
            } catch (cancelled: CancellationException) {
                // The preload's owner may have gone away while this screen is
                // still awaiting its result. Only the current caller's own
                // cancellation is terminal; otherwise create/join a fresh task.
                currentCoroutineContext().ensureActive()
                synchronized(lock) { if (resolved[key]?.value === known) resolved.remove(key) }
                return nextVersion()
            }
        }
        return try {
            val result = choose(version, item, episode, quality, retry, hints, from, revision, selectionIntent, intent,
                retryFailureKind, switchingFrom, userRetry, failedCandidates)
            deferred.complete(result)
            if (intent != null) synchronized(lock) {
                if (version == routeVersion && selectionIntents[selectionKey]?.intent == selectionIntent && manualIntents[item.id] == intent && preferred[item.id] == from) {
                    val current = "${workKey(item, hints, version)}|${item.episodeKey(episode) ?: episode}|${quality?.label ?: ""}|${revisionLocked(item.id)}"
                    if (resolved.size >= 64 && !resolved.containsKey(current)) resolved.keys.firstOrNull()?.let { resolved.remove(it) }
                    resolved[current] = CachedPlayback(deferred, System.currentTimeMillis() + RESOLVED_MS)
                    selectionIntents[selectionKey] = SelectionIntent(selectionIntent, current)
                }
            }
            result
        } catch (t: Throwable) {
            synchronized(lock) {
                if (resolved[key]?.value === deferred) resolved.remove(key)
            }
            deferred.completeExceptionally(t)
            throw t
        }
    }

    fun confirmPlayback(work: String, episode: Int, line: String, episodeKey: String? = null) = synchronized(lock) {
        val key = "$work:${episodeKey ?: episode}"
        if (preferred.containsKey(work) || selectedLines[key] != line || confirmedLines[work] == line) return@synchronized
        if (confirmedLines.size >= 256) confirmedLines.remove(confirmedLines.keys.first())
        confirmedLines[work] = line
        preferenceRevisions[work] = ++revisionClock
        trimRevisionsLocked()
        forgetPreparedLocked(work)
    }

    fun hasManualSelection(work: String): Boolean = synchronized(lock) { preferred.containsKey(work) }

    suspend fun sources(item: MediaItem, episode: Int, hints: WorkHints = WorkHints(), complete: Boolean = false): PlaySources = withCurrentRoutes {
        val attempts = attempts(item, episode, hints, complete)
        val flags = attempts.groupBy { it.source.key }.mapValues { (_, values) -> values.map { it.line.name }.toSet() }
        val seen = LinkedHashMap<String, SourceOption>()
        for (a in attempts) {
            val multiple = flags.getValue(a.source.key).size > 1
            val key = if (multiple) a.lineKey else a.source.key
            if (!seen.containsKey(key)) seen[key] = SourceOption(key, if (multiple) "${a.source.name} / ${a.line.name.ifEmpty { "默认" }}" else a.source.name)
        }
        val list = seen.values.toList()
        val selectionKey = "${item.id}:${item.episodeKey(episode) ?: episode}"
        synchronized(lock) {
            val current = selectedLines[selectionKey]?.takeIf(seen::containsKey) ?: selected[selectionKey]
            PlaySources(list, current?.takeIf(seen::containsKey), preferred.containsKey(item.id))
        }
    }

    private suspend fun attempts(item: MediaItem, episode: Int, hints: WorkHints, complete: Boolean = false, from: String? = null): List<Attempt> {
        val single = hints.single ?: (item.type == MediaType.MOVIE)
        val search = candidates(item, hints, complete)
        val candidates = search.items
        val lines = candidates.flatMap { it.lines }
        val key = item.episodeKey(episode)
        var primary = referenceCatalogue(candidates)
        var number = episode
        if (key != null) {
            fun carries(line: Line) = !PlaybackMatchers.numbering(line).numeric && key in line.positionalKeys
            primary = primary?.takeIf(::carries) ?: lines.firstOrNull(::carries)
            number = primary?.positionalKeys?.indexOf(key)?.plus(1) ?: 0
        }
        val plan = primary?.let { PlaybackMatchers.numbering(it) }
        val wanted = plan?.byNumber?.get(number)
        val out = ArrayList<Attempt>()
        for (c in candidates) {
            for (line in c.lines) {
                if (from != null && from != c.source.key && from != playbackLineKey(c.source.key, line.name)) continue
                val other = PlaybackMatchers.numbering(line)
                val isTvBox = line.episodes.firstOrNull()?.format == "tvbox"
                val target = when {
                    single -> if (episode == 1) line.episodes.firstOrNull() else null
                    plan?.numeric == true -> when {
                        other.numeric -> other.byNumber[number]
                        isTvBox && number in 1..line.episodes.size -> line.episodes[number - 1]
                        else -> null
                    }
                    line === primary -> wanted
                    other.numeric -> if (isTvBox) other.byNumber[number] else null
                    wanted == null -> null
                    else -> {
                        val identity = key ?: primary.positionalKeys[number - 1]
                        val index = line.positionalKeys.indexOf(identity)
                        line.episodes.getOrNull(index)
                            ?: PlaybackMatchers.sameIssue(wanted, primary, line)
                            ?: if (isTvBox && number in 1..line.episodes.size) line.episodes[number - 1] else null
                    }
                }
                if (target == null) continue
                val chapterSeriesKey = if (!single && key == null && !c.weak && plan?.numeric == true &&
                    other.numeric && target.number == episode && (item.type == MediaType.TV || item.type == MediaType.ANIME) &&
                    c.lines.count { it.name == line.name } == 1) {
                    val identity = Json.stringify(listOf(item.id, c.source.key, c.vodId, c.run, line.name, target.format))
                    MessageDigest.getInstance("SHA-256").digest(identity.toByteArray(Charsets.UTF_8)).toHexString()
                } else null
                out.add(Attempt(c.source, line, target, chapterSeriesKey, c.defaultRules))
            }
        }
        if (out.isEmpty()) {
            if (!complete) return attempts(item, episode, hints, complete = true, from = from)
            if (from?.startsWith("tvbox:") != true) search.defaultRulesError?.let { throw it }
            throw IllegalStateException(Copy.Extra.NO_EPISODE)
        }
        return out
    }

    private suspend fun choose(
        version: Long,
        item: MediaItem,
        episode: Int,
        quality: Quality?,
        retry: Boolean,
        hints: WorkHints,
        from: String?,
        revision: Long,
        selectionIntent: Long,
        intent: Long?,
        retryFailureKind: FailureKind?,
        switchingFrom: Playback?,
        userRetry: Boolean,
        failedCandidates: Set<String>,
    ): Playback {
        val selectionKey = "${item.id}:${item.episodeKey(episode) ?: episode}"
        val previous = synchronized(lock) { selected[selectionKey] }
        if (retry && previous != null) {
            setBack(item.id, previous, version)
            if (retryFailureKind != null && version == routeVersion) health?.recordFailure(previous, retryFailureKind, item.id, episode)
        }
        val now = System.currentTimeMillis()
        // A viewer's choice applies to the work, including retries and next-episode preloads.
        val asked = if (intent != null) from else synchronized(lock) { preferred[item.id] }
        val keep = when {
            asked != null || intent != null || userRetry -> null
            retryFailureKind != null && switchingFrom != null -> switchingFrom.lineKey
            else -> synchronized(lock) { confirmedLines[item.id] }
        }
        var rawAttempts = attempts(item, episode, hints, from = asked)
        if (keep != null && rawAttempts.none { it.lineKey == keep }) {
            rawAttempts = attempts(item, episode, hints, complete = true)
        }
        val excluded = if (retry && from == null && !userRetry) failedCandidates else emptySet()
        val recovering = excluded.isNotEmpty() || (retryFailureKind != null && switchingFrom != null)
        val winner = synchronized(lock) { winners[item.id] }
        val ranks = rawAttempts.associateWith {
            health?.rankFor(it.source.key, item.id, now) ?: HealthVerdict(false, 0.5)
        }
        val selectable = rawAttempts.filter { !recovering || it.candidateId !in excluded }
        fun priority(attempt: Attempt) = asked != null || routeIdOf(attempt.source.key) == BUILTIN_DRPY_ID
        val (sameLine, others) = selectable.partition { keep != null && it.lineKey == keep }
        val sorted = others.filter { priority(it) || !ranks.getValue(it).cooled }.sortedWith(Comparator { a, b ->
            fun score(attempt: Attempt) = SourceOrderScore(
                behind = synchronized(lock) { (behind[behindKey(item.id, attempt.source.key)] ?: 0L) > now } ||
                    ranks[attempt]?.cooled == true,
                previous = attempt.source.key == previous,
                winner = attempt.source.key == winner,
            )
            val order = DeliverySpeed.compareSourceOrder(score(a), score(b), retry)
            if (order != 0) order else HealthRules.compareRank(ranks.getValue(a), ranks.getValue(b))
        })
        val alternatives = if (retry && previous != null && asked == null && routeIdOf(previous) != BUILTIN_DRPY_ID) {
            sorted.filter { it.source.key != previous }
        } else emptyList()
        val ordered = alternatives.ifEmpty { sorted }
        val lastChance = if (alternatives.isNotEmpty()) sorted.filter { it.source.key == previous } else emptyList()

        val routeOrder = customRoutes?.enabledRouteOrder()
        fun inRouteOrder(list: List<Attempt>): List<List<Attempt>> {
            if (asked != null || routeOrder == null) return listOf(list)
            val groups = list.groupBy { routeIdOf(it.source.key) }
            return routeOrder.mapNotNull(groups::get)
        }

        val failed = HashMap<Attempt, Throwable>()
        val enough = minOf((quality ?: Quality.Q1080P).rank, Quality.Q1080P.rank).toDouble()
        fun worth(shown: Quality?): Double = if (shown != null) minOf(shown.rank.toDouble(), enough) else 1.5

        suspend fun contest(list: List<Attempt>): Playback = coroutineScope {
            val winner = CompletableDeferred<Playback>()
            val cLock = Any()
            class LiveEntry(val attempt: Attempt, val started: Long, val cancellation: MediaRequestCancellation = MediaRequestCancellation(), @Volatile var reached: Reached? = null)
            val live = ArrayList<LiveEntry>()
            val held = ArrayList<Triple<Attempt, Playback, DeliveryScore>>()
            val pending = list.toMutableList()
            var over = false
            var settling = false
            var waiting = false
            var extended = false
            val jobs = ArrayList<kotlinx.coroutines.Job>()
            val startedAt = HashMap<Attempt, Long>()

            fun track(job: kotlinx.coroutines.Job) {
                synchronized(cLock) { if (over) job.cancel() else jobs.add(job) }
            }

            fun stop(keep: Attempt?) {
                over = true
                for (entry in live) {
                    if (entry.attempt === keep) continue
                    if (keep != null && System.currentTimeMillis() - entry.started >= turnMs) {
                        setBack(item.id, entry.attempt.source.key, version)
                    }
                    entry.cancellation.cancel()
                }
                for (j in jobs) j.cancel()
            }

            fun win(attempt: Attempt, playback: Playback) {
                synchronized(cLock) {
                    if (over) return
                    stop(attempt)
                }
                synchronized(lock) {
                    val current = version == routeVersion && selectionIntents[selectionKey]?.intent == selectionIntent &&
                        (if (intent != null) manualIntents[item.id] == intent else preferenceRevisions[item.id] == revision)
                    if (current) {
                        if (intent != null) preferLocked(item.id, from)
                        if (selected.size > 512) selected.keys.firstOrNull()?.let { selected.remove(it) }
                        selected[selectionKey] = attempt.source.key
                        if (selectedLines.size > 512) selectedLines.keys.firstOrNull()?.let { selectedLines.remove(it) }
                        selectedLines[selectionKey] = attempt.lineKey
                        if (winners.size > 256) winners.keys.firstOrNull()?.let { winners.remove(it) }
                        winners[item.id] = attempt.source.key
                        val finished = System.currentTimeMillis()
                        val started = startedAt[attempt] ?: finished
                        health?.recordSuccess(attempt.source.key, item.id, episode, finished,
                            startupSec = (finished - started).coerceAtLeast(0L) / 1000.0, quality = playback.quality)
                    }
                }
                winner.complete(playback.copy(
                    candidateId = attempt.candidateId,
                    lineKey = attempt.lineKey,
                    drpy = attempt.drpy,
                    chapterSeriesKey = attempt.chapterSeriesKey,
                    builtIn = attempt.defaultRules != null,
                ))
            }

            fun settleNow() {
                val best = synchronized(cLock) {
                    if (over || held.isEmpty()) return
                    held.reduce { a, b -> if (DeliverySpeed.compare(b.third, a.third) > 0) b else a }
                }
                win(best.first, best.second)
            }

            fun scheduleSettle(delayMs: Long) {
                val j = launch {
                    delay(delayMs)
                    val shouldExtend = synchronized(cLock) {
                        if (over) return@launch
                        val poor = held.all { it.third.picture < Quality.Q720P.rank.toDouble() }
                        if (poor && !extended && live.any { it.reached != null }) {
                            extended = true
                            true
                        } else false
                    }
                    if (shouldExtend) {
                        delay(betterPictureMs)
                        settleNow()
                    } else {
                        settleNow()
                    }
                }
                track(j)
            }

            lateinit var startMore: () -> Unit
            lateinit var runPatient: () -> Unit

            runPatient = {
                val j = launch {
                    while (true) {
                        val waitMs = synchronized(cLock) {
                            waiting = false
                            if (over || live.isEmpty()) return@launch
                            if (held.isNotEmpty()) return@launch
                            val lastStarted = live.maxOf { it.started }
                            lastStarted + firstSegmentGraceMs - System.currentTimeMillis()
                        }
                        if (waitMs > 0L) {
                            delay(waitMs)
                            continue
                        }
                        val picked = synchronized(cLock) {
                            if (over || live.isEmpty() || held.isNotEmpty()) return@launch
                            val answered = live.filter { it.reached != null }
                            if (answered.isEmpty()) null
                            else {
                                val nowMs = System.currentTimeMillis()
                                answered.reduce { a, b ->
                                    fun score(e: LiveEntry) = DeliveryScore(worth(e.reached!!.shown), e.reached!!.margin())
                                    val compared = DeliverySpeed.compare(score(b), score(a))
                                    fun rate(e: LiveEntry) = e.reached!!.received().toDouble() / max(1L, nowMs - e.started)
                                    if (compared > 0 || (compared == 0 && rate(b) > rate(a))) b else a
                                }
                            }
                        }
                        if (picked == null) {
                            delay(100L)
                            continue
                        }
                        picked.reached!!.margin()?.takeIf { it < DeliverySpeed.PLAYBACK_HEADROOM }?.let { setBack(item.id, picked.attempt.source.key, version) }
                        win(picked.attempt, picked.reached!!.playback)
                        return@launch
                    }
                }
                track(j)
            }

            fun onDelivered(entry: LiveEntry, reached: Reached) {
                if (synchronized(cLock) { over }) return
                if (reached.playback.format == "mp4" && entry.attempt.drpy) {
                    win(entry.attempt, reached.playback)
                    return
                }
                val margin = reached.margin()
                if (margin != null && margin < DeliverySpeed.PLAYBACK_HEADROOM) setBack(item.id, entry.attempt.source.key, version)
                else synchronized(lock) { if (version == routeVersion) behind.remove(behindKey(item.id, entry.attempt.source.key)) }
                val value = worth(reached.shown)
                if (value >= enough && margin != null && margin >= DeliverySpeed.PLAYBACK_HEADROOM) {
                    win(entry.attempt, reached.playback)
                    return
                }
                var triggerSettle = false
                synchronized(cLock) {
                    if (over) return
                    live.remove(entry)
                    held.add(Triple(entry.attempt, reached.playback, DeliveryScore(value, margin)))
                    if (!settling) {
                        settling = true
                        triggerSettle = true
                    }
                }
                startMore()
                if (synchronized(cLock) { !over && live.isEmpty() }) settleNow()
                else if (triggerSettle) scheduleSettle(betterPictureMs)
            }

            fun onLose(entry: LiveEntry, error: Throwable) {
                var emptyWithHeld = false
                var emptyNoHeld = false
                synchronized(cLock) {
                    live.remove(entry)
                    if (over) return
                    setBack(item.id, entry.attempt.source.key, version)
                    failed[entry.attempt] = error
                    if (version == routeVersion) {
                        health?.recordFailure(
                            entry.attempt.source.key,
                            if (error is AlignmentMismatch) FailureKind.ALIGNMENT else if (entry.reached == null) FailureKind.PROBE else FailureKind.FIRST_SEGMENT,
                            item.id,
                            episode,
                        )
                    }
                    if (live.isEmpty()) {
                        if (held.isNotEmpty()) emptyWithHeld = true else emptyNoHeld = true
                    }
                }
                startMore()
                val stillEmpty = synchronized(cLock) { !over && live.isEmpty() }
                if (stillEmpty) {
                    if (emptyWithHeld || synchronized(cLock) { held.isNotEmpty() }) settleNow()
                    else if (emptyNoHeld) {
                        synchronized(cLock) { stop(null) }
                        winner.completeExceptionally(IllegalStateException(Copy.Extra.UNAVAILABLE))
                    }
                }
            }

            startMore = {
                val spawned = ArrayList<LiveEntry>()
                var startPatient = false
                synchronized(cLock) {
                    if (over) return@synchronized
                    val nowMs = System.currentTimeMillis()
                    while (pending.isNotEmpty() &&
                        live.count { nowMs - it.started < turnMs } < 3 &&
                        live.size < LIVE_MAX
                    ) {
                        // DRPY mirrors share one JS runtime. Start a mirror's timeout only when it can run.
                        val index = pending.indexOfFirst { candidate ->
                            !candidate.drpy || live.none { it.attempt.source.key == candidate.source.key }
                        }
                        if (index < 0) break
                        val attempt = pending.removeAt(index)
                        val entry = LiveEntry(attempt, System.currentTimeMillis())
                        startedAt[attempt] = entry.started
                        live.add(entry)
                        spawned.add(entry)
                    }
                    if (!waiting && live.isNotEmpty()) {
                        waiting = true
                        startPatient = true
                    }
                }
                for (entry in spawned) {
                    val turnJob = launch {
                        delay(turnMs + 5L)
                        if (!synchronized(cLock) { over }) startMore()
                    }
                    val probeJob = launch(Dispatchers.IO) {
                        if (synchronized(cLock) { over }) return@launch
                        val reaching = probeScope.async { probe(entry.attempt, quality, entry.cancellation) }
                        try {
                            val reached = withTimeout(REACH_MS) { reaching.await() }
                            if (synchronized(cLock) { over }) return@launch
                            val source = entry.attempt.source.key
                            val candidate = reached.playback
                            candidate.duration?.let { health?.observeDuration(item.id, episode, source, it) }
                            val origin = switchingFrom?.sourceKey
                            if (origin != null && origin != source && alignment != null) {
                                val history = health?.durationHistory(item.id, episode, origin, source) ?: DurationHistory(emptyList(), emptyList())
                                val input = DurationInput(switchingFrom.duration, switchingFrom.durationSource ?: "missing",
                                    candidate.duration, candidate.durationSource ?: "missing")
                                if (AlignmentRules.durationVerdict(input, history, alignment).verdict == "suspect") throw AlignmentMismatch()
                            }
                            entry.reached = reached
                            reached.whole.await()
                            onDelivered(entry, reached)
                        } catch (t: Throwable) {
                            if (t is CancellationException && t !is TimeoutCancellationException) throw t
                            entry.cancellation.cancel()
                            val failure = if (t is TimeoutCancellationException) IllegalStateException("片源响应超时", t) else t
                            if (!synchronized(cLock) { over }) {
                                onFailureLog(entry.attempt.source.key, "probe: ${failure.message}", System.currentTimeMillis() - entry.started)
                                onLose(entry, failure)
                            }
                        } finally {
                            if (!reaching.isCompleted) { entry.cancellation.cancel(); reaching.cancel() }
                        }
                    }
                    track(turnJob)
                    track(probeJob)
                }
                if (startPatient) runPatient()
                if (synchronized(cLock) { !over && live.isEmpty() && held.isEmpty() && pending.isEmpty() }) {
                    winner.completeExceptionally(IllegalStateException(Copy.Extra.UNAVAILABLE))
                }
            }

            try {
                startMore()
                winner.await()
            } finally {
                synchronized(cLock) { if (!over) stop(null) }
            }
        }

        suspend fun tryGroup(group: List<Attempt>): Playback? {
            if (group.isEmpty()) return null
            return try { contest(group) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { null }
        }
        fun eligible(attempt: Attempt) = priority(attempt) || health?.rankFor(attempt.source.key, item.id)?.cooled != true
        fun transient(attempt: Attempt) = TRANSIENT_RE.containsMatchIn(failed[attempt]?.message.orEmpty())
        tryGroup(sameLine)?.let { return it }
        tryGroup(sameLine.filter(::transient))?.let { return it }
        for (group in inRouteOrder(ordered) + inRouteOrder(lastChance)) {
            tryGroup(group.filter(::eligible))?.let { return it }
        }
        val allAttempts = attempts(item, episode, hints, complete = true, from = asked)
        val tried = failed.keys.mapTo(HashSet()) { it.candidateId }
        val (healthy, cooled) = allAttempts.filter {
            it.candidateId !in excluded && it.candidateId !in tried
        }.partition(::eligible)
        val groups = listOf(healthy, if (userRetry || recovering) cooled else cooled.filter { it.drpy })
        for (group in groups.flatMap(::inRouteOrder)) {
            tryGroup(group)?.let { return it }
        }
        // Callers without a rejected address can still reconnect the only catalogue source once.
        if (!recovering && retryFailureKind != null && previous != null && allAttempts.all { it.source.key == previous }) {
            val remaining = allAttempts.filter { it !in failed }
            if (remaining.isNotEmpty()) return contest(remaining)
        }
        val again = allAttempts.filter { attempt ->
            attempt !in sameLine && (attempt.drpy || eligible(attempt)) && transient(attempt)
        }.take(3)
        for (group in inRouteOrder(again)) {
            tryGroup(group)?.let { return it }
        }
        throw IllegalStateException(if (recovering || allAttempts.all { it.drpy }) Copy.Extra.LINES_EXHAUSTED else Copy.Extra.UNAVAILABLE)
    }

    private fun setBack(itemId: String, sourceKey: String, version: Long? = null) {
        synchronized(lock) {
            if (version != null && version != routeVersion) return
            val now = System.currentTimeMillis()
            if (behind.size >= 1024) {
                behind.entries.removeAll { it.value <= now }
                if (behind.size >= 1024) behind.keys.firstOrNull()?.let { behind.remove(it) }
            }
            behind[behindKey(itemId, sourceKey)] = now + SET_BACK_MS
        }
    }

    private fun behindKey(itemId: String, sourceKey: String): String = "$itemId:$sourceKey"

    private suspend fun probe(
        attempt: Attempt,
        quality: Quality?,
        cancellation: MediaRequestCancellation,
    ): Reached = withTimeout(REACH_MS) {
        if (cancellation.cancelled) throw CancellationException("请求已取消")
        val episode = attempt.target
        val source = attempt.source
        val rules = attempt.defaultRules ?: SourceRules.EMPTY
        if (episode.tvBoxSiteKey != null && customRoutes != null) {
            return@withTimeout withTimeout(15_000L) resolveSpider@{
                val cfg = customRoutes.loadActiveConfig() ?: throw IllegalStateException(Copy.Extra.SOURCE_UNAVAILABLE)
                val site = cfg.sites.firstOrNull { it.key == episode.tvBoxSiteKey }
                    ?: throw IllegalStateException(Copy.Extra.SOURCE_UNAVAILABLE)
                val result = withContext(Dispatchers.IO) {
                    customRoutes.play(site, episode.tvBoxPlayFlag.orEmpty(), episode.tvBoxRawId ?: episode.url)
                }
                val resolvedUrl = result.url.trim()
                val public = runCatching { PublicNetwork.validatePublicUrl(resolvedUrl) }.isSuccess
                val localProxy = if (public) false else runCatching {
                    val uri = URI(resolvedUrl)
                    uri.scheme == "http" && uri.host == "127.0.0.1" && uri.path == "/proxy" && uri.port > 0
                }.getOrDefault(false)
                check(public || localProxy) { "自定义线路未返回有效播放地址" }
                val format = result.format.takeIf { it in setOf("hls", "mp4") }
                    ?: PlaybackMatchers.tvBoxStreamFormat(resolvedUrl, episode.tvBoxPlayFlag)
                if (public && attempt.drpy) {
                    return@resolveSpider probeMedia(episode.copy(url = resolvedUrl, format = format),
                        source.copy(mediaHeaders = result.headers), rules, quality, cancellation)
                }
                Reached(
                    Playback(
                        url = resolvedUrl,
                        format = format,
                        sourceKey = source.key,
                        headers = result.headers,
                        publicMedia = public,
                        mediaHeaderAddress = resolvedUrl,
                    ),
                    CompletableDeferred(Unit),
                    shown = null,
                    received = { 1L },
                )
            }
        }
        probeMedia(episode, source, rules, quality, cancellation)
    }

    private suspend fun probeMedia(
        episode: Episode,
        source: PlaySource,
        rules: SourceRules,
        quality: Quality?,
        cancellation: MediaRequestCancellation,
    ): Reached {
        val scope = source.mediaHeaders?.let { PublicMediaScope(source.key, it, episode.url) }
        val headers = scope?.headers.orEmpty()
        if (episode.format == "mp4") {
            val rangeHeaders = headers + ("Range" to "bytes=0-16383")
            val resp = mediaFetcher?.open(episode.url, rangeHeaders) ?: withContext(Dispatchers.IO) {
                PublicNetwork.openPublic(
                    episode.url,
                    headers = rangeHeaders,
                    connectTimeoutMs = 8000,
                    readTimeoutMs = 9000,
                    onConnection = cancellation::trackConnection,
                )
            }
            cancellation.trackResponse(resp)
            val head = try {
                if (resp.statusCode !in listOf(200, 206)) throw IllegalStateException("媒体不可用（${resp.statusCode}）")
                if (Regex("text/html|application/(?:json|xml)|\\+(?:json|xml)(?:[;\\s]|$)", RegexOption.IGNORE_CASE).containsMatchIn(resp.contentType)) {
                    throw IllegalStateException("媒体不可用")
                }
                withContext(Dispatchers.IO) {
                    val prefix = java.io.ByteArrayOutputStream()
                    val buffer = ByteArray(4096)
                    while (prefix.size() < 16384) {
                        currentCoroutineContext().ensureActive()
                        if (cancellation.cancelled) throw CancellationException("请求已取消")
                        val count = resp.stream.read(buffer, 0, minOf(buffer.size, 16384 - prefix.size()))
                        if (count < 0) break
                        prefix.write(buffer, 0, count)
                        if (MediaHead.isMp4Head(prefix.toByteArray())) break
                    }
                    prefix.toByteArray()
                }.also { if (!MediaHead.isMp4Head(it)) throw IllegalStateException("媒体不可用") }
            } finally { resp.close() }
            warmCache.registerSource(episode.url, source, rules, false, scope)
            val duration = DurationReader.mp4(head)
            val chapters = ChapterReader.mp4 { offset, count ->
                if (offset >= head.size) ByteArray(0)
                else head.copyOfRange(offset.toInt(), minOf(head.size, offset.toInt() + count))
            }
            return Reached(
                Playback(url = episode.url, format = "mp4", sourceKey = source.key, duration = duration.seconds,
                    durationSource = duration.source, intro = chapters.intro, outro = chapters.outro,
                    headers = headers, publicMedia = scope != null, mediaHeaderAddress = scope?.address),
                CompletableDeferred(Unit),
                shown = null,
                received = { head.size.toLong() },
            )
        }

        suspend fun manifest(url: String): Pair<String, String> {
            val requestHeaders = scope?.headersFor(url).orEmpty()
            return mediaFetcher?.text(url, requestHeaders) ?: withContext(Dispatchers.IO) {
                PublicNetwork.getText(url, requestHeaders, connectTimeoutMs = 8000, readTimeoutMs = 9000, onConnection = cancellation::trackConnection)
            }
        }

        var current = episode.url
        var selectedQuality: Quality? = null
        var qualities: List<Quality>? = null
        var preserveTimeline = false

        for (depth in 0 until 4) {
            if (cancellation.cancelled) throw CancellationException("请求已取消")
            val (text, finalUrl) = manifest(current)
            if (!text.trimStart().startsWith("#EXTM3U")) throw IllegalStateException("播放清单无效")
            if (Regex("#EXT-X-MEDIA:.*TYPE=(?:AUDIO|SUBTITLES)").containsMatchIn(text)) preserveTimeline = true
            val variants = PlaybackMatchers.manifestVariants(text, finalUrl)
            if (variants.isNotEmpty() || text.contains("#EXT-X-ENDLIST")) {
                warmCache.warm(current, finalUrl, text.toByteArray(Charsets.UTF_8), "application/vnd.apple.mpegurl", scope)
            }
            if (variants.isNotEmpty()) {
                qualities = variants.mapNotNull { it.quality }.distinct().sortedByDescending { it.rank }
                val desired = (quality ?: Quality.Q1080P).rank
                val chosen = variants.sortedWith(
                    compareBy<ManifestVariant> { abs((it.quality?.rank ?: desired) - desired) }
                        .thenByDescending { it.bandwidth }
                ).first()
                val audio = chosen.audioGroup?.let { requiredAudioPlaylist(text, it, finalUrl) }
                if (audio != null) {
                    preserveTimeline = true
                    val (track, trackUrl) = manifest(audio)
                    check(track.trimStart().startsWith("#EXTM3U") && track.lineSequence().any { it.trimStart().startsWith("#EXTINF:") }) {
                        "音轨清单无效"
                    }
                    if (track.contains("#EXT-X-ENDLIST")) {
                        warmCache.warm(audio, trackUrl, track.toByteArray(Charsets.UTF_8), "application/vnd.apple.mpegurl", scope)
                    }
                }
                selectedQuality = chosen.quality
                current = chosen.url
                continue
            }

            val filtered = if (preserveTimeline) text else PlaylistFilter.filterPlaylist(text, finalUrl, source, rules).text
            val duration = DurationReader.hls(filtered)
            val chapters = ChapterReader.hls(filtered)
            val first = if (text.contains("#EXTINF:")) {
                warmCache.firstSegment(text, finalUrl, source, rules, preserveTimeline)
            } else null
            if (first == null) throw IllegalStateException("播放清单没有媒体分片")

            val keyDeferred = first.keyUrl?.let { kUrl ->
                probeScope.async { fetchKey(kUrl, cancellation, scope) }
            }

            val segmentStarted = System.currentTimeMillis()
            val range = first.range
            val segmentHeaders = scope?.headersFor(first.url).orEmpty()
            val requestHeaders = if (range == null) segmentHeaders else segmentHeaders + ("Range" to range.header)
            val resp = mediaFetcher?.open(first.url, requestHeaders) ?: withContext(Dispatchers.IO) {
                PublicNetwork.openPublic(first.url, headers = requestHeaders, connectTimeoutMs = 8000, readTimeoutMs = 15000,
                    onConnection = cancellation::trackConnection)
            }
            cancellation.trackResponse(resp)
            val statusOk = resp.statusCode == 200 || (range != null && resp.statusCode == 206)
            val rangeMismatch = range != null && resp.statusCode == 206 &&
                resp.contentRange?.startsWith("bytes ${range.start}-${range.end}/") == false
            if (!statusOk || resp.contentType.contains("text/html", ignoreCase = true) || rangeMismatch) {
                val code = resp.statusCode
                resp.close()
                throw IllegalStateException("媒体分片不可用（$code）")
            }

            val fullFileForRange = range != null && resp.statusCode == 200
            if (fullFileForRange) {
                if (resp.contentLength in 0L until (range!!.start + range.length)) {
                    resp.close()
                    throw IllegalStateException("媒体分片不完整")
                }
                if (range.start > 0L) {
                    try {
                        withContext(Dispatchers.IO) {
                            var toSkip = range.start
                            val scratch = ByteArray(8192)
                            while (toSkip > 0L) {
                                if (cancellation.cancelled) throw CancellationException("请求已取消")
                                val skipped = resp.stream.read(scratch, 0, minOf(scratch.size.toLong(), toSkip).toInt())
                                if (skipped <= 0) throw IllegalStateException("媒体分片不完整")
                                toSkip -= skipped
                            }
                        }
                    } catch (failure: Throwable) {
                        resp.close()
                        throw failure
                    }
                }
            }

            val buf = ByteArray(16384)
            val limitBytes = if (fullFileForRange) range!!.length else Long.MAX_VALUE
            val firstWant = minOf(buf.size.toLong(), limitBytes).toInt()
            val firstCount = try { withContext(Dispatchers.IO) { resp.stream.read(buf, 0, firstWant) } }
            catch (failure: Throwable) { resp.close(); throw failure }
            if (firstCount <= 0) {
                resp.close()
                throw IllegalStateException("媒体分片为空")
            }
            val opening = buf.copyOf(firstCount)
            val expectedLength = range?.length ?: resp.contentLength
            // A partial resource must never occupy the whole-resource cache key.
            val shared = if (range == null) warmCache.share(first.url, resp.finalUrl, resp.contentType, expectedLength, scope) else null
            shared?.write(opening)
            val size = AtomicLong(opening.size.toLong())
            var ended = size.get() >= limitBytes
            val complete = AtomicBoolean(false)
            val measuredUntil = AtomicLong(0L)
            val headParts = ArrayList<ByteArray>().apply { add(opening) }
            var shown: Quality?

            try {
                val keyBytes = keyDeferred?.await()
                fun clearBytes(): ByteArray {
                    val totalLen = headParts.sumOf { it.size }
                    val joined = ByteArray(totalLen)
                    var p = 0
                    for (part in headParts) {
                        System.arraycopy(part, 0, joined, p, part.size)
                        p += part.size
                    }
                    return if (first.iv != null && keyBytes != null) PictureSize.clearHead(joined, keyBytes, first.iv) else joined
                }

                var startBytes = if (first.sealed) null else clearBytes()
                var picture = startBytes?.let { PictureSize.pictureOf(it) }
                while (picture == null && startBytes != null && !ended &&
                    (startBytes.size < 188 || (startBytes[0].toInt() and 0xff) == 0x47) &&
                    size.get() < PICTURE_BYTES
                ) {
                    if (cancellation.cancelled) throw CancellationException("请求已取消")
                    val want = minOf(buf.size.toLong(), limitBytes - size.get()).toInt()
                    val n = withContext(Dispatchers.IO) { resp.stream.read(buf, 0, want) }
                    if (n <= 0) {
                        ended = true
                        break
                    }
                    val chunk = buf.copyOf(n)
                    if (size.addAndGet(n.toLong()) >= limitBytes) ended = true
                    headParts.add(chunk)
                    shared?.write(chunk)
                    startBytes = clearBytes()
                    picture = PictureSize.pictureOf(startBytes)
                }
                shown = picture?.let { Quality.forPicture(it.width, it.height) }
            } catch (t: Throwable) {
                resp.close()
                if (shared != null) warmCache.finishFlow(first.url, shared, false, scope)
                throw t
            }

            val whole = CompletableDeferred<Unit>()
            probeScope.launch {
                val startedAt = System.currentTimeMillis()
                try {
                    while (!ended && size.get() < limitBytes) {
                        if (cancellation.cancelled || System.currentTimeMillis() - startedAt > FIRST_SEGMENT_MS) {
                            throw IllegalStateException("片源响应超时")
                        }
                        val want = minOf(buf.size.toLong(), limitBytes - size.get()).toInt()
                        val n = resp.stream.read(buf, 0, want)
                        if (n <= 0) break
                        size.addAndGet(n.toLong())
                        if (shared != null && !shared.write(buf, n)) {
                            measuredUntil.set(System.currentTimeMillis())
                            warmCache.finishFlow(first.url, shared, false, scope)
                            whole.complete(Unit)
                            return@launch
                        }
                    }
                    if (expectedLength > 0L && expectedLength != size.get()) {
                        throw IllegalStateException("媒体分片不完整")
                    }
                    complete.set(true)
                    measuredUntil.set(System.currentTimeMillis())
                    if (shared != null) warmCache.finishFlow(first.url, shared, true, scope)
                    whole.complete(Unit)
                } catch (t: Throwable) {
                    if (shared != null) warmCache.finishFlow(first.url, shared, false, scope)
                    whole.completeExceptionally(t)
                } finally {
                    resp.close()
                }
            }

            val targetUrl = if (preserveTimeline) episode.url else current
            warmCache.registerSource(targetUrl, source, rules, preserveTimeline, scope)
            val several = !qualities.isNullOrEmpty() && qualities.size > 1
            val label = if (several) selectedQuality else (shown ?: selectedQuality)
            val playback = Playback(
                url = targetUrl,
                format = "hls",
                sourceKey = source.key,
                quality = if (!preserveTimeline) label else null,
                qualities = if (!preserveTimeline && several) qualities else null,
                duration = duration.seconds,
                durationSource = duration.source,
                intro = chapters.intro,
                outro = chapters.outro,
                headers = headers,
                publicMedia = scope != null,
                mediaHeaderAddress = scope?.address,
            )
            return Reached(playback, whole, shown ?: selectedQuality, margin = {
                DeliverySpeed.playbackMargin(first.seconds, expectedLength.takeIf { it > 0L }, size.get(),
                    (measuredUntil.get().takeIf { it > 0L } ?: System.currentTimeMillis()) - segmentStarted, complete.get())
            }) { size.get() }
        }
        throw IllegalStateException("播放清单嵌套过深")
    }

    private suspend fun fetchKey(url: String, cancellation: MediaRequestCancellation, scope: PublicMediaScope?): ByteArray = withContext(Dispatchers.IO) {
        val headers = scope?.headersFor(url).orEmpty()
        val resp = mediaFetcher?.open(url, headers) ?: PublicNetwork.openPublic(url, headers = headers, connectTimeoutMs = 8000,
            readTimeoutMs = 9000, onConnection = cancellation::trackConnection)
        try {
            if (resp.statusCode != 200) throw IllegalStateException("播放密钥不可用（${resp.statusCode}）")
            val key = PublicNetwork.readLimited(resp.stream, resp.contentLength, 4096)
            if (key.size != 16) throw IllegalStateException("播放密钥无效")
            warmCache.warm(url, resp.finalUrl, key, resp.contentType.ifEmpty { "application/octet-stream" }, scope)
            key
        } finally {
            resp.close()
        }
    }

    private suspend fun candidates(item: MediaItem, hints: WorkHints, complete: Boolean, preview: Boolean = false): CandidateSearch = withCurrentRoutes { version ->
        val key = workKey(item, hints, version)
        var start = false
        val lookup = synchronized(lock) {
            val now = catalogueClock()
            val cached = cache[key]
            if (cached != null && cached.expires > now) return@withCurrentRoutes cached.value
            val recent = cached?.takeIf { !it.reused && now - it.expires < CATALOGUE_MS }?.value
            inflight[key] ?: CatalogueLookup(recent).also { inflight[key] = it; start = true }
        }
        if (start) searchScope.launch {
            try {
                val result = searchCandidates(item, hints, lookup, preview = { items ->
                    lookup.preview.complete(CandidateSearch(items, pending = true, version = version))
                }) { early ->
                    val head = CandidateSearch(early, pending = true, version = version)
                    lookup.first.complete(head)
                    lookup.preview.complete(head)
                }.copy(version = version)
                synchronized(lock) {
                    if (routeVersion == version) {
                        if (cache.size >= 128 && key !in cache) cache.remove(cache.keys.first())
                        val lifetime = when {
                            result.defaultRulesError != null -> 5_000L
                            result.items.isEmpty() || lookup.reused -> 20_000L
                            else -> CATALOGUE_MS
                        }
                        cache[key] = CachedCandidates(result, catalogueClock() + lifetime, lookup.reused)
                    }
                    if (inflight[key] === lookup) inflight.remove(key)
                }
                lookup.preview.complete(result)
                lookup.first.complete(result)
                lookup.complete.complete(result)
            } catch (error: Throwable) {
                synchronized(lock) { if (inflight[key] === lookup) inflight.remove(key) }
                lookup.preview.completeExceptionally(error)
                lookup.first.completeExceptionally(error)
                lookup.complete.completeExceptionally(error)
            }
        }
        when {
            complete -> lookup.complete.await()
            preview -> lookup.preview.await()
            else -> lookup.first.await()
        }
    }

    suspend fun mp4Chapters(url: String): ChapterMarks {
        val cancellation = MediaRequestCancellation()
        val pending = probeScope.async {
            ChapterReader.mp4 { offset, count ->
                val range = mapOf("Range" to "bytes=$offset-${offset + count - 1}")
                val response = mediaFetcher?.open(url, range) ?: PublicNetwork.openPublic(url, headers = range,
                    connectTimeoutMs = 3000, readTimeoutMs = 3000, onConnection = cancellation::trackConnection)
                cancellation.trackResponse(response)
                try {
                    if (response.statusCode == 200 && offset == 0L || response.statusCode == 206 &&
                        response.contentRange?.startsWith("bytes $offset-") == true) {
                        val buffer = ByteArray(count)
                        var read = 0
                        while (read < count) {
                            val n = response.stream.read(buffer, read, count - read)
                            if (n <= 0) break
                            read += n
                        }
                        buffer.copyOf(read)
                    } else ByteArray(0)
                } finally { response.close() }
            }
        }
        return try {
            withTimeout(5000L) { pending.await() }
        } finally {
            if (!pending.isCompleted) {
                pending.cancel()
                probeScope.launch { cancellation.cancel() }
            }
        }
    }

    private suspend fun getCatalogueJson(url: String, timeoutMs: Int): Map<String, Any?> {
        // DNS and HttpURLConnection may block beyond their socket timeouts. Bound the real
        // workers and let the caller's deadline cancel its wait, even during DNS.
        val connection = MediaRequestCancellation()
        val request = searchScope.async {
            searchLimiter.withPermit {
                val text = catalogueFetcher?.getJson(url, timeoutMs) ?: PublicNetwork.getText(
                    url, connectTimeoutMs = timeoutMs, readTimeoutMs = timeoutMs,
                    onConnection = connection::trackConnection,
                ).first
                Json.parseObject(text)
            }
        }
        try {
            return request.await()
        } finally {
            if (!request.isCompleted) {
                request.cancel()
                searchScope.launch { connection.cancel() }
            }
        }
    }

    private fun parseVod(raw: Any?): RawVod {
        val m = Json.row(raw)
        return RawVod(
            vodId = m["vod_id"]?.toString(),
            vodName = m["vod_name"] as? String,
            vodYear = m["vod_year"]?.toString(),
            typeName = m["type_name"] as? String,
            vodPlayFrom = m["vod_play_from"] as? String,
            vodPlayUrl = m["vod_play_url"] as? String,
            vodArea = m["vod_area"] as? String,
        )
    }

    private fun apiUrl(api: String, params: Map<String, String>): String {
        val sep = if ('?' in api) '&' else '?'
        val query = params.entries.joinToString("&") { (k, v) ->
            "${URLEncoder.encode(k, "UTF-8")}=${URLEncoder.encode(v, "UTF-8")}"
        }
        return "$api$sep$query"
    }

    private fun rankCandidates(found: List<Candidate>, order: List<String?>?): List<Candidate> {
        val aligned = PlaybackMatchers.alignRun(found)
        if (order == null) return PlaybackMatchers.rankAligned(aligned)
        val groups = aligned.groupBy { routeIdOf(it.source.key) }
        val ordered = ArrayList<Candidate>(aligned.size)
        for (routeId in order) {
            groups[routeId]?.let { ordered.addAll(PlaybackMatchers.rankAligned(it)) }
        }
        for ((routeId, items) in groups) {
            if (routeId !in order) ordered.addAll(PlaybackMatchers.rankAligned(items))
        }
        return ordered
    }

    private suspend fun searchCandidates(
        item: MediaItem,
        hints: WorkHints,
        lookup: CatalogueLookup,
        preview: (List<Candidate>) -> Unit,
        early: (List<Candidate>) -> Unit,
    ): CandidateSearch {
        val resolver = customRoutes
        val order = resolver?.enabledRouteOrder()
        if (order?.isEmpty() == true) throw IllegalStateException(Copy.Extra.NO_ENABLED_ROUTES)
        val useDefault = if (order != null) null in order else resolver?.usesBuiltInRoutes() != false
        val useCustom = if (order != null) order.any { it != null } else resolver?.hasActiveRoute() == true
        if (resolver == null || !useCustom) return CandidateSearch(
            if (useDefault) searchBuiltInCandidates(item, hints, lookup, early = early) else emptyList(),
        )
        if (!useDefault) return CandidateSearch(searchCustomRouteCandidates(resolver, item, hints, order, lookup, early = early))
        return coroutineScope {
            val snapshots = Array(2) { emptyList<Candidate>() }
            var builtInDone = false
            var customDone = false
            val emptyRoutes = HashSet<String>()
            val resultLock = Any()
            fun publishLocked() {
                val ranked = rankCandidates(snapshots.flatMap { it }, order)
                if (order == null) {
                    if (ranked.isNotEmpty()) early(ranked)
                    return
                }
                val activeIndex = order.indexOfFirst { routeId ->
                    val hasItems = ranked.any { routeIdOf(it.source.key) == routeId }
                    val done = if (routeId == null) builtInDone else customDone || routeId in emptyRoutes
                    hasItems || !done
                }
                if (activeIndex >= 0) {
                    val activeRoute = order[activeIndex]
                    val primary = ranked.filter { routeIdOf(it.source.key) == activeRoute }
                    if (primary.isNotEmpty()) early(primary)
                    else if (activeRoute == BUILTIN_DRPY_ID && snapshots[0].isNotEmpty()) {
                        val verified = ranked.filter { routeIdOf(it.source.key) == null && !it.weak }
                        if (PlaybackMatchers.catalogueNumbers(verified, hints.totalEpisodes, pending = true).isNotEmpty()) {
                            preview(verified)
                        }
                    }
                }
            }
            fun publish(index: Int, candidates: List<Candidate>) {
                synchronized(resultLock) {
                    snapshots[index] = candidates
                    publishLocked()
                }
            }
            val builtIn = async {
                runCatching { searchBuiltInCandidates(item, hints, lookup, rankOutput = false) { publish(0, it) } }.also { res ->
                    synchronized(resultLock) {
                        builtInDone = true
                        snapshots[0] = res.getOrDefault(emptyList())
                        publishLocked()
                    }
                }
            }
            val custom = async {
                runCatching {
                    searchCustomRouteCandidates(resolver, item, hints, order, lookup, rankOutput = false, onEmptyRoute = { routeId ->
                        synchronized(resultLock) {
                            emptyRoutes.add(routeId)
                            publishLocked()
                        }
                    }) { publish(1, it) }
                }.also { res ->
                    synchronized(resultLock) {
                        customDone = true
                        snapshots[1] = res.getOrDefault(emptyList())
                        publishLocked()
                    }
                }
            }
            val results = listOf(builtIn.await(), custom.await())
            currentCoroutineContext().ensureActive()
            val customError = results[1].exceptionOrNull()
            if (results.all { it.isFailure }) {
                if (customError?.message == Copy.Extra.PLUGIN_APPROVAL_REQUIRED) throw customError
                throw results.first().exceptionOrNull()!!
            }
            val items = rankCandidates(results.flatMap { it.getOrDefault(emptyList()) }, order)
            if (items.isEmpty() && customError?.message == Copy.Extra.PLUGIN_APPROVAL_REQUIRED) throw customError
            val error = results.first().exceptionOrNull() as? DefaultSourcesUnavailable
            if (error != null && items.isEmpty()) throw error
            CandidateSearch(items, error)
        }
    }

    // TvBoxManager scopes each site to its repository before building the playback candidates.
    private fun routeIdOf(sourceKey: String): String? =
        sourceKey.takeIf { it.startsWith("tvbox:") }?.removePrefix("tvbox:")?.substringBefore(':')

    private fun isUtilityTvBoxSite(site: TvBoxSite): Boolean {
        val text = "${site.key} ${site.name} ${site.api}".lowercase(Locale.US)
        return text.contains("push_agent") ||
            text.contains("csp_config") ||
            text.contains("panconfig") ||
            text.contains("mypan") ||
            text.contains("panmarket") ||
            text.contains("douban") ||
            text.contains("csp_ygp") ||
            text.contains("alllive") ||
            text.contains("kugou") ||
            text.contains("tingshu") ||
            text.contains("bookai") ||
            text.contains("配置┃中心") ||
            text.contains("我的┃网盘") ||
            text.contains("网盘┃应用") ||
            text.contains("明星┃mv") ||
            text.contains("哔哩┃合集") ||
            text.contains("csp_bili")
    }

    private fun TvBoxSite.catalogueKey(): String = crawlerKey.ifBlank { key.substringAfter(':') }

    private fun isCloudDriveTvBoxSite(site: TvBoxSite): Boolean =
        CloudDriveRules.cloudOnlySource(site.catalogueKey(), site.name, site.api)

    private fun selectTvBoxSites(all: List<TvBoxSite>, loggedInDrives: Set<CloudDriveProvider>): List<TvBoxSite> {
        val eligible = all.filter { it.searchable && it.type in setOf(0, 1, 3, 4) && !isUtilityTvBoxSite(it) }
            .ifEmpty { all.filter { it.searchable && it.type in setOf(0, 1, 3, 4) && !it.key.equals("push_agent", ignoreCase = true) } }
        if (eligible.isEmpty()) return emptyList()

        val cloudMatched = ArrayList<TvBoxSite>()
        val directSites = ArrayList<TvBoxSite>()
        for (site in eligible) {
            val cloudOnly = isCloudDriveTvBoxSite(site)
            val exclusiveDrive = CloudDriveRules.siteProvider(site.catalogueKey(), site.name)
            if (cloudOnly && (loggedInDrives.isEmpty() || exclusiveDrive != null && exclusiveDrive !in loggedInDrives)) continue
            if (cloudOnly) cloudMatched.add(site) else directSites.add(site)
        }
        return cloudMatched + directSites
    }

    private suspend fun searchCustomRouteCandidates(
        resolver: CustomRouteResolver,
        item: MediaItem,
        hints: WorkHints,
        order: List<String?>?,
        lookup: CatalogueLookup,
        rankOutput: Boolean = true,
        onEmptyRoute: (String) -> Unit = {},
        early: (List<Candidate>) -> Unit,
    ): List<Candidate> = coroutineScope {
        val cfg = resolver.loadActiveConfig() ?: throw IllegalStateException(Copy.Extra.UNAVAILABLE)
        val loggedInDrives = resolver.configuredCloudProviders()
        val customOrder = order?.filterNotNull().orEmpty()
        val now = catalogueClock()
        fun prioritizeSites(list: List<TvBoxSite>): List<TvBoxSite> = synchronized(lock) {
            val (notCooled, cooled) = list.partition { (failures["tvbox:${it.key}"]?.until ?: 0L) <= now }
            val activePool = notCooled.ifEmpty { cooled }
            val (healthy, recentFailures) = activePool.partition { !failures.containsKey("tvbox:${it.key}") }
            healthy + recentFailures
        }
        val sites = if (customOrder.size > 1) {
            val byRoute = cfg.sites.groupBy { it.key.substringBefore(':') }
            val grouped = ArrayList<TvBoxSite>(cfg.sites.size)
            for (routeId in customOrder) {
                byRoute[routeId]?.let { grouped.addAll(prioritizeSites(selectTvBoxSites(it, loggedInDrives))) }
            }
            for ((routeId, routeSites) in byRoute) {
                if (routeId !in customOrder) grouped.addAll(prioritizeSites(selectTvBoxSites(routeSites, loggedInDrives)))
            }
            grouped
        } else {
            prioritizeSites(selectTvBoxSites(cfg.sites, loggedInDrives))
        }
        if (sites.isEmpty()) throw IllegalStateException(Copy.Extra.SOURCE_UNAVAILABLE)

        val terms = PlaybackMatchers.workTerms(item.title, hints.aliases ?: emptyList())
        val headReady = CompletableDeferred<List<Candidate>?>()
        val headLock = Any()
        val got = ArrayList<Candidate>()
        var graceJob: kotlinx.coroutines.Job? = null
        var weakGraceJob: kotlinx.coroutines.Job? = null
        var remaining = sites.size
        val remainingByRoute = HashMap<String?, Int>()
        for (site in sites) {
            val routeId = routeIdOf("tvbox:${site.key}")
            remainingByRoute[routeId] = (remainingByRoute[routeId] ?: 0) + 1
        }
        customOrder.filterNot(remainingByRoute::containsKey).forEach(onEmptyRoute)
        var successes = 0
        var failedCount = 0
        var approvalErrors = 0

        fun toRawVod(vod: TvBoxVod): RawVod = RawVod(
            vodId = vod.id,
            vodName = vod.name,
            vodYear = vod.year.ifBlank { null },
            typeName = vod.typeName.ifBlank { null },
            vodPlayFrom = vod.playFrom.ifBlank { null },
            vodPlayUrl = vod.playUrl.ifBlank { null },
            vodArea = vod.area.ifBlank { null },
        )

        suspend fun querySite(site: TvBoxSite, priority: Int): List<Candidate> {
            val mediaHeaders = if (site.type == 0 || site.type == 1) {
                site.headers.mapKeys { it.key.lowercase(Locale.US) }
                    .filterKeys { it == "referer" || it == "user-agent" || it == "accept" }
            } else null
            val sourceKey = "tvbox:${site.key}"
            customSearchLimiter.acquire()
            val permitReleased = AtomicBoolean(false)
            val permitTransferred = AtomicBoolean(false)
            fun releasePermitOnce() {
                if (permitReleased.compareAndSet(false, true)) customSearchLimiter.release()
            }
            val asked = catalogueClock()
            val deadline = asked + catalogueTimeoutMs.toLong()

            suspend fun <T> runCustomCall(remainingMs: Long, block: () -> T): T {
                if (remainingMs <= 0L) throw IllegalStateException("片源响应超时")
                val interruptLock = Any()
                var runningThread: Thread? = null
                var interrupted = false
                val call = searchScope.async {
                    synchronized(interruptLock) {
                        if (interrupted) throw CancellationException()
                        runningThread = Thread.currentThread()
                    }
                    try {
                        block()
                    } finally {
                        synchronized(interruptLock) {
                            runningThread = null
                            Thread.interrupted()
                        }
                        if (permitTransferred.get()) releasePermitOnce()
                    }
                }
                call.invokeOnCompletion { if (permitTransferred.get()) releasePermitOnce() }
                return try {
                    withTimeout(remainingMs) { call.await() }
                } catch (t: Throwable) {
                    if (t is TimeoutCancellationException || t is CancellationException) {
                        permitTransferred.set(true)
                        synchronized(interruptLock) {
                            interrupted = true
                            runningThread?.interrupt()
                        }
                        call.cancel()
                        if (call.isCompleted) releasePermitOnce()
                    }
                    throw t
                }
            }

            return try {
                val found = ArrayList<Candidate>()
                val seen = HashSet<String>()
                searchLoop@ for ((termIndex, term) in terms.withIndex()) {
                    val remainingForSearch = deadline - catalogueClock()
                    if (termIndex > 0 && remainingForSearch < 1_000L) break@searchLoop
                    val list = runCustomCall(remainingForSearch) { resolver.search(site, term, quick = true) }
                    synchronized(lock) { successes++ }
                    val matching = list.asSequence()
                        .filter { PlaybackMatchers.matchTvBoxTitleLoose(item, toRawVod(it), hints) != null }
                        .take(3)
                        .toList()
                    for (vod in matching) {
                        if (vod.id.isBlank() || !seen.add(vod.id)) continue
                        val detailed = if (vod.playUrl.isNotBlank()) vod else {
                            val remainingForDetail = deadline - catalogueClock()
                            if (remainingForDetail <= 0L) break@searchLoop
                            runCustomCall(remainingForDetail) { resolver.detail(site, vod.id) } ?: continue
                        }
                        val fullVod = if (detailed === vod) vod else detailed.copy(
                            name = detailed.name.takeIf { it.isNotBlank() && it != detailed.id } ?: vod.name,
                            year = detailed.year.ifBlank { vod.year },
                            typeName = detailed.typeName.ifBlank { vod.typeName },
                            area = detailed.area.ifBlank { vod.area },
                        )
                        val raw = toRawVod(fullVod)
                        val match = PlaybackMatchers.matchTvBoxTitleLoose(item, raw, hints) ?: continue
                        val range = match.range
                        val cloudOnly = isCloudDriveTvBoxSite(site)
                        val parsedLines = if (site.vodOnly && (site.type == 0 || site.type == 1)) {
                            PlaybackMatchers.parseLines(fullVod.playFrom, fullVod.playUrl, URI(site.api))
                        } else if (site.type == 0 || site.type == 1) {
                            PlaybackMatchers.parseLines(fullVod.playFrom, fullVod.playUrl)
                                .ifEmpty { PlaybackMatchers.parseTvBoxLines(site.key, fullVod.playFrom, fullVod.playUrl, loggedInDrives, cloudOnly) }
                        } else {
                            PlaybackMatchers.parseTvBoxLines(site.key, fullVod.playFrom, fullVod.playUrl, loggedInDrives, cloudOnly)
                        }
                        val lines = PlaybackMatchers.matchedLines(match, parsedLines, hints.totalEpisodes)
                        if (lines.isNotEmpty()) {
                            val bestLineScore = lines.maxOf { PlaybackMatchers.tvBoxPlayLineScore(it, loggedInDrives, cloudOnly) }
                            val syntheticSource = PlaySource(
                                key = sourceKey,
                                name = site.name.ifBlank { site.key },
                                api = site.api,
                                enabled = true,
                                priority = bestLineScore * 1000 + priority,
                                adPaths = emptyList(),
                                fingerprints = emptyList(),
                                mediaHeaders = mediaHeaders,
                            )
                            val parsedYear = LEADING_YEAR_RE.find(fullVod.year.trim())?.value?.toIntOrNull()
                            found.add(
                                Candidate(
                                    source = syntheticSource,
                                    vodId = fullVod.id,
                                    lines = lines,
                                    dubbed = PlaybackMatchers.titleKey(fullVod.name).dubbed,
                                    weak = match.weak || parsedYear == null,
                                    categoryFallback = match.requiresEpisodes,
                                    metadataMissing = parsedYear == null || PlaybackMatchers.classifySourceType(fullVod.typeName) == null,
                                    run = range?.let { it.last - it.first + 1 },
                                )
                            )
                        }
                    }
                    if (found.isNotEmpty()) break@searchLoop
                }
                synchronized(lock) { failures.remove(sourceKey) }
                found
            } catch (t: Throwable) {
                if (t is CancellationException && t !is TimeoutCancellationException) throw t
                val needsApproval = t.message == Copy.Extra.PLUGIN_APPROVAL_REQUIRED
                synchronized(lock) {
                    failedCount++
                    if (needsApproval) {
                        approvalErrors++
                    } else {
                        val before = failures[sourceKey]
                        val count = (before?.count ?: 0) + 1
                        val nowMs = catalogueClock()
                        failures[sourceKey] = FailureState(
                            count = count,
                            until = if (count >= 2) nowMs + 60_000L else 0L,
                            since = before?.since ?: nowMs,
                        )
                    }
                }
                onFailureLog(sourceKey, "tvbox-search: ${t.message}", catalogueClock() - asked)
                lookup.onTimeout(sourceKey, t) ?: throw t
            } finally {
                if (!permitTransferred.get()) releasePermitOnce()
            }
        }

        val routePriority = if (customOrder.size > 1) {
            (customOrder + sites.map { routeIdOf("tvbox:${it.key}") }).distinct()
        } else emptyList()

        fun primaryCandidatesLocked(): List<Candidate> {
            if (got.isEmpty()) return emptyList()
            val ranked = rankCandidates(got, order)
            if (routePriority.size <= 1) return ranked
            val activeRoute = routePriority.firstOrNull { routeId ->
                ranked.any { routeIdOf(it.source.key) == routeId } || (remainingByRoute[routeId] ?: 0) > 0
            } ?: return emptyList()
            return ranked.filter { routeIdOf(it.source.key) == activeRoute }
        }

        fun earlySnapshotLocked(): List<Candidate>? {
            val primary = primaryCandidatesLocked()
            if (primary.isEmpty()) return null
            return if (rankOutput) primary else got.toList()
        }

        val jobs = sites.mapIndexed { index, site ->
            async(Dispatchers.IO) {
                val priority = sites.size - index
                val res = runCatching { querySite(site, priority) }.recoverCatching { error ->
                    currentCoroutineContext().ensureActive()
                    val temporary = error is TimeoutCancellationException || error is java.net.SocketTimeoutException ||
                        TRANSIENT_RE.containsMatchIn(error.message.orEmpty())
                    if (site.api != BUNDLED_DRPY_JS_API || !temporary) throw error
                    querySite(site, priority)
                }
                currentCoroutineContext().ensureActive()
                var completeWith: List<Candidate>? = null
                val siteRouteId = routeIdOf("tvbox:${site.key}")
                val emptyRoute: Boolean
                synchronized(headLock) {
                    remaining--
                    remainingByRoute[siteRouteId] = ((remainingByRoute[siteRouteId] ?: 1) - 1).coerceAtLeast(0)
                    val value = res.getOrNull()
                    if (value != null && value.isNotEmpty()) {
                        got.addAll(value)
                    }
                    emptyRoute = remainingByRoute[siteRouteId] == 0 && got.none { routeIdOf(it.source.key) == siteRouteId }
                    if (!headReady.isCompleted) {
                        if (remaining == 0) {
                            graceJob?.cancel()
                            graceJob = null
                            weakGraceJob?.cancel()
                            weakGraceJob = null
                            completeWith = if (got.isEmpty()) null else if (rankOutput) {
                                rankCandidates(got, order).takeIf { it.isNotEmpty() }
                            } else got.toList()
                            if (completeWith == null) headReady.complete(null)
                        } else {
                            val primary = primaryCandidatesLocked()
                            if (primary.isNotEmpty()) {
                                if (remainingByRoute[BUILTIN_DRPY_ID] == 0 && primary.any {
                                        !it.weak && routeIdOf(it.source.key) == BUILTIN_DRPY_ID
                                    }) {
                                    graceJob?.cancel()
                                    weakGraceJob?.cancel()
                                    completeWith = if (rankOutput) primary else got.toList()
                                } else if (primary.any { !it.weak }) {
                                    weakGraceJob?.cancel()
                                    weakGraceJob = null
                                    if (graceJob == null) {
                                        graceJob = launch {
                                            delay(searchGraceMs)
                                            val snap = synchronized(headLock) {
                                                if (!isActive || headReady.isCompleted || remaining == 0) return@synchronized null
                                                if (graceJob === coroutineContext[Job]) graceJob = null
                                                earlySnapshotLocked()
                                            }
                                            if (snap != null) headReady.complete(snap)
                                        }
                                    }
                                } else if (graceJob == null && weakGraceJob == null) {
                                    val waitMs = max(searchGraceMs, weakSearchGraceMs)
                                    weakGraceJob = launch {
                                        delay(waitMs)
                                        val snap = synchronized(headLock) {
                                            if (!isActive || headReady.isCompleted || remaining == 0) return@synchronized null
                                            if (weakGraceJob === coroutineContext[Job]) weakGraceJob = null
                                            earlySnapshotLocked()
                                        }
                                        if (snap != null) headReady.complete(snap)
                                    }
                                }
                            }
                        }
                    }
                }
                if (emptyRoute && siteRouteId != null) onEmptyRoute(siteRouteId)
                completeWith?.let { headReady.complete(it) }
                res
            }
        }

        val head = headReady.await()
        if (head != null) early(head)
        val results = jobs.map { it.await() }
        val found = results.flatMap { it.getOrElse { emptyList() } }
        if (found.isEmpty() && sites.all { it.api == BUNDLED_DRPY_JS_API }) {
            val messages = results.map { it.exceptionOrNull()?.message.orEmpty() }
            if (messages.all { "站点请求失败（HTTP 403）" in it }) throw IllegalStateException(Copy.Extra.DRPY_ACCESS_DENIED)
            if (messages.all { "drpy 二级没有返回影片信息" in it }) throw IllegalStateException(Copy.Extra.DRPY_MISSING_DETAIL)
        }
        if (found.isEmpty() && synchronized(lock) { successes == 0 }) {
            val needsApproval = synchronized(lock) { approvalErrors > 0 && approvalErrors == failedCount }
            throw IllegalStateException(if (needsApproval) Copy.Extra.PLUGIN_APPROVAL_REQUIRED else Copy.Extra.UNAVAILABLE)
        }
        if (rankOutput) rankCandidates(found, order) else found
    }

    private suspend fun searchBuiltInCandidates(
        item: MediaItem,
        hints: WorkHints,
        lookup: CatalogueLookup,
        rankOutput: Boolean = true,
        early: (List<Candidate>) -> Unit,
    ): List<Candidate> = coroutineScope {
        var successes = 0
        val rules = loadDefaultRules()
        val enabled = rules.sources.filter { it.enabled }.sortedByDescending { it.priority }
        if (enabled.isEmpty()) return@coroutineScope emptyList()

        suspend fun ask(source: PlaySource): List<Candidate> {
            val asked = catalogueClock()
            if (synchronized(lock) { (failures[source.key]?.until ?: 0L) > asked }) {
                throw IllegalStateException("片源冷却中")
            }
            try {
                val found = ArrayList<Candidate>()
                val seen = HashSet<String>()
                withTimeout(catalogueTimeoutMs.toLong()) {
                    searchLoop@ for (term in PlaybackMatchers.workTerms(item.title, hints.aliases ?: emptyList())) {
                        for (page in 1..2) {
                            val url = apiUrl(source.api, mapOf("ac" to "videolist", "wd" to term, "pg" to page.toString()))
                            val payload = getCatalogueJson(url, catalogueTimeoutMs)
                            val listRaw = payload["list"] as? List<*> ?: throw IllegalStateException("片源数据格式无效")
                            synchronized(lock) { successes++ }
                            val matchingRows = listRaw.asSequence().map(::parseVod)
                                .filter { it.vodId !in source.excludedRecordIds && PlaybackMatchers.matchRecord(item, it, hints) != null }.take(4)
                            for (raw in matchingRows) {
                                val id = raw.vodId ?: continue
                                if (!seen.add(id)) continue
                                val exact = if (!raw.vodPlayUrl.isNullOrEmpty()) {
                                    raw
                                } else {
                                    val detailUrl = apiUrl(source.api, mapOf("ac" to "videolist", "ids" to id))
                                    val detailPayload = getCatalogueJson(detailUrl, catalogueTimeoutMs)
                                    Json.list(detailPayload["list"]).map { parseVod(it) }.firstOrNull { it.vodId == id }
                                } ?: continue
                                val match = PlaybackMatchers.matchRecord(item, exact, hints) ?: continue
                                val range = match.range
                                val parsed = PlaybackMatchers.parseLines(exact.vodPlayFrom ?: "", exact.vodPlayUrl ?: "")
                                val lines = PlaybackMatchers.matchedLines(match, parsed, hints.totalEpisodes)
                                if (lines.isNotEmpty()) {
                                    found.add(
                                        Candidate(
                                            source = source,
                                            vodId = id,
                                            lines = lines,
                                            dubbed = PlaybackMatchers.titleKey(exact.vodName ?: "").dubbed,
                                            weak = match.weak,
                                            categoryFallback = match.requiresEpisodes,
                                            run = range?.let { it.last - it.first + 1 },
                                            defaultRules = rules,
                                        )
                                    )
                                }
                            }
                            if (found.isNotEmpty()) break@searchLoop
                            val pagecount = (payload["pagecount"] as? Number)?.toInt() ?: payload["pagecount"]?.toString()?.toIntOrNull() ?: 1
                            if (page >= pagecount) break
                        }
                    }
                }
                synchronized(lock) { failures.remove(source.key) }
                return found
            } catch (t: Throwable) {
                if (t is CancellationException && t !is TimeoutCancellationException) throw t
                synchronized(lock) {
                    val before = failures[source.key]
                    val count = (before?.count ?: 0) + 1
                    val unreachable = PublicNetwork.unreachableHere(t)
                    failures[source.key] = FailureState(
                        count = count,
                        until = if (count >= 3) catalogueClock() + 30_000L else 0L,
                        since = if (unreachable) 0L else before?.since ?: catalogueClock(),
                    )
                }
                onFailureLog(source.key, "search: ${t.message}", catalogueClock() - asked)
                return lookup.onTimeout(source.key, t, source) ?: throw t
            }
        }

        val headReady = CompletableDeferred<List<Candidate>?>()
        val headLock = Any()
        val got = ArrayList<Candidate>()
        val awaited = synchronized(lock) {
            enabled.filter { !failures.containsKey(it.key) }.map { it.key }.toHashSet()
        }
        var graceJob: kotlinx.coroutines.Job? = null
        var remaining = enabled.size
        if (remaining == 0) headReady.complete(null)

        val jobs = enabled.map { source ->
            async(Dispatchers.IO) {
                val res = runCatching { ask(source) }
                currentCoroutineContext().ensureActive()
                var completeWith: List<Candidate>? = null
                synchronized(headLock) {
                    awaited.remove(source.key)
                    remaining--
                    val value = res.getOrNull()
                    if (value != null && value.isNotEmpty()) {
                        got.addAll(value)
                        if (graceJob == null && !headReady.isCompleted) {
                            val verified = value.filterNot { it.weak }
                            val confirmed = verified.isNotEmpty() && ((hints.single ?: (item.type == MediaType.MOVIE)) ||
                                PlaybackMatchers.catalogueNumbers(verified, hints.totalEpisodes, pending = true).isNotEmpty())
                            graceJob = launch {
                                delay(if (confirmed) minOf(searchGraceMs, 300L) else searchGraceMs)
                                val snap = synchronized(headLock) { got.toList() }
                                headReady.complete(snap)
                            }
                        }
                    }
                    if (got.isNotEmpty() && (awaited.isEmpty() || remaining == 0) && !headReady.isCompleted) {
                        completeWith = got.toList()
                    } else if (remaining == 0 && got.isEmpty()) {
                        headReady.complete(null)
                    }
                }
                completeWith?.let {
                    graceJob?.cancel()
                    headReady.complete(it)
                }
                res
            }
        }

        val head = headReady.await()
        if (head != null) early(if (rankOutput) PlaybackMatchers.rank(head) else head)

        val results = jobs.map { it.await() }
        var found = results.flatMap { it.getOrElse { emptyList() } }
        if (found.isNotEmpty()) return@coroutineScope if (rankOutput) PlaybackMatchers.rank(found) else found
        val stumbled = ArrayList<PlaySource>()
        val silent = ArrayList<PlaySource>()
        for (i in enabled.indices) {
            if (results[i].isFailure) {
                val s = enabled[i]
                silent.add(s)
                val f = synchronized(lock) { failures[s.key] }
                if ((f?.count ?: 0) < 3 && f?.since != 0L) stumbled.add(s)
            }
        }
        if (found.isEmpty() && stumbled.isNotEmpty()) {
            delay(requeryDelayMs)
            val again = stumbled.map { s -> async(Dispatchers.IO) { runCatching { ask(s) } } }.map { it.await() }
            found = again.flatMap { it.getOrElse { emptyList() } }
            val stillSilent = ArrayList<PlaySource>()
            for (s in silent) {
                val idx = stumbled.indexOf(s)
                if (idx < 0 || again[idx].isFailure) stillSilent.add(s)
            }
            silent.clear()
            silent.addAll(stillSilent)
        }
        if (found.isEmpty() && synchronized(lock) { successes == 0 }) {
            throw IllegalStateException(Copy.Extra.UNAVAILABLE)
        }
        val unanswered = silent.any { s ->
            val f = synchronized(lock) { failures[s.key] }
            f != null && catalogueClock() - f.since < SOURCE_GONE_AFTER
        }
        if (found.isEmpty() && unanswered) {
            throw IllegalStateException(Copy.Extra.UNAVAILABLE)
        }
        if (rankOutput) PlaybackMatchers.rank(found) else found
    }

    companion object {
        private const val REACH_MS = 10_000L
        private const val FIRST_SEGMENT_MS = 25_000L
        private const val LIVE_MAX = 8
        private const val SET_BACK_MS = 10 * 60_000L
        private const val PICTURE_BYTES = 64 * 1024L
        private const val RESOLVED_MS = 3 * 60_000L
        private const val CATALOGUE_MS = 5 * 60_000L
        private const val SOURCE_GONE_AFTER = 2 * 60_000L
        private val LEADING_YEAR_RE = Regex("^\\d{4}")
        private val TRANSIENT_RE = Regex("网络请求失败|请求已取消|片源响应超时|（(?:HTTP )?(?:408|429|5\\d\\d)）|媒体分片不完整|媒体分片为空|timed out|timeout|connection reset", RegexOption.IGNORE_CASE)
    }
}
