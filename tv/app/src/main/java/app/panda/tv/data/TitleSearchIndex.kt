package app.panda.tv.data

import app.panda.tv.model.Json
import java.text.Normalizer
import java.util.Locale

/** The same vocabulary and per-syllable matching rules as src/shared/title-search.ts. */
class TitleSearchIndex(dictionaryJson: String, titles: String) {
    private data class Entry(val title: String, val key: String, val variants: String)
    private data class Match(val score: Double, val offset: Int, val length: Int)
    private val ranges: List<Pair<Int, String>>
    private val variants: Map<String, String>
    private val readings: Map<Char, List<String>>
    private val pairs = HashMap<String, MutableList<Entry>>()
    val size: Int
    val generatedAt: String

    init {
        val dictionary = Json.parseObject(dictionaryJson)
        require((dictionary["version"] as? Number)?.toInt() == 1) { "Invalid initials dictionary" }
        ranges = Json.list(dictionary["ranges"]).map { raw ->
            val range = Json.list(raw)
            Pair((range[0] as Number).toInt(), range[1] as String)
        }
        variants = Json.row(dictionary["variants"]).mapValues { it.value as String }
        readings = buildMap {
            for ((key, raw) in Json.row(dictionary["readings"])) put(key.single(), Json.list(raw).filterIsInstance<String>())
            for (letter in "abcdefghijklmnopqrstuvwxyz0123456789") put(letter, listOf(letter.toString()))
        }
        val lines = titles.lineSequence().iterator()
        require(lines.hasNext() && lines.next() == "# Panda title index v1") { "Invalid title vocabulary" }
        generatedAt = if (lines.hasNext()) lines.next().removePrefix("# ") else ""
        var count = 0
        for (line in lines) {
            val parts = line.split('\t', limit = 3)
            if (parts.size != 3 || !KEY.matches(parts[0])) continue
            // The generator stores NFKC titles. The index counts letters and digits only.
            val title = parts[2].filter { isTitleCharacter(it.code) }
            if (title.length != parts[0].length) continue
            index(Entry(title, parts[0], parts[1]))
            count++
        }
        size = count
    }

    private fun index(entry: Entry) {
        val letters = entry.variants.takeIf { it.isNotEmpty() }?.split('|')
        fun add(pair: String) {
            val bucket = pairs.getOrPut(pair) { ArrayList() }
            if (bucket.lastOrNull() !== entry) bucket.add(entry)
        }
        for (i in 0 until entry.key.lastIndex) {
            add(entry.key.substring(i, i + 2))
            if (letters != null) for (a in letters[i]) for (b in letters[i + 1]) add("$a$b")
            for (word in readings[entry.title[i].lowercaseChar()].orEmpty()) {
                if (word.length > 1) add(word.take(2))
                else for (next in readings[entry.title[i + 1].lowercaseChar()].orEmpty()) add(word + next[0])
            }
        }
    }

    fun hints(input: String, limit: Int = 8): List<String> {
        return terms(input, limit)
    }

    private fun characterLetters(character: String): String {
        if (ASCII.matches(character)) return character.lowercase(Locale.ROOT)
        val code = Character.codePointAt(character, 0)
        variants[code.toString()]?.let { return it }
        for ((start, letters) in ranges) {
            val offset = code - start
            if (offset >= 0 && offset < letters.length) return letters[offset].toString()
        }
        return "?"
    }

    private fun variantExpression(query: String) = Regex(
        "(?:^|\\|)" + query.map { "[^|]*$it[^|]*" }.joinToString("\\|") + "(?=\\||$)",
    )

    private fun initialsMatch(entry: Entry, query: String, expression: Regex): Match? {
        var offset = entry.key.indexOf(query)
        var alternate = false
        if (offset < 0 && entry.variants.isNotEmpty()) {
            val found = expression.find(entry.variants)
            if (found != null) {
                offset = entry.variants.take(found.range.first).count { it == '|' } + if (found.value.startsWith('|')) 1 else 0
                alternate = true
            }
        }
        if (offset < 0) return null
        val exact = offset == 0 && entry.key.length == query.length
        val base = if (exact) 0 else if (offset == 0) 10 else 40 + offset
        return Match(base + (if (alternate) 2 else 0) + (entry.key.length - query.length) / 1000.0, offset, query.length)
    }

    private fun pinyinMatch(title: String, query: String): Match? {
        if (query.length < 3) return null
        for (start in 0 until title.lastIndex) {
            val first = readings[title[start].lowercaseChar()] ?: continue
            if (first.none { query.startsWith(it) }) continue
            // Only store reachable input positions, even when several syllables fit.
            var offsets = setOf(0)
            for (i in start until title.length) {
                val next = HashSet<Int>()
                for (word in readings[title[i].lowercaseChar()].orEmpty()) for (at in offsets) {
                    if (!query.startsWith(word, at)) continue
                    val end = at + word.length
                    if (end == query.length && i > start) {
                        val length = i - start + 1
                        val base = if (start > 0) 35.0 + start else if (length == title.length) -0.5 else 5.0
                        return Match(base + (title.length - length) / 1000.0, start, length)
                    }
                    if (end < query.length) next.add(end)
                }
                if (next.isEmpty()) break
                offsets = next
            }
        }
        return null
    }

    private fun match(entry: Entry, query: String, expression: Regex): Match? {
        val initials = initialsMatch(entry, query, expression)
        val full = pinyinMatch(entry.title, query)
        return if (full != null && (initials == null || full.score < initials.score)) full else initials
    }

    fun score(title: String, query: String): Double {
        val characters = titleCharacters(title)
        val plain = characters.joinToString("").lowercase(Locale.ROOT)
        val literal = titleCharacters(query).joinToString("").lowercase(Locale.ROOT)
        val offset = if (literal.isNotEmpty()) plain.indexOf(literal) else -1
        if (offset == 0 && plain == literal) return -2.0
        val initials = initialQuery(query) ?: return if (offset >= 0) -1.0 else Double.POSITIVE_INFINITY
        if (offset >= 0) return if (offset == 0) 3.0 else 4.0
        val letters = characters.map(::characterLetters)
        val key = letters.joinToString("") { it.take(1) }
        return match(Entry(plain, key, letters.joinToString("|")), initials, variantExpression(initials))?.score ?: Double.POSITIVE_INFINITY
    }

    fun terms(input: String, limit: Int = 6): List<String> {
        val query = initialQuery(input) ?: return emptyList()
        if (limit <= 0) return emptyList()
        val expression = variantExpression(query)
        val found = ArrayList<Pair<String, Double>>()
        for (entry in pairs[query.take(2)].orEmpty()) {
            val hit = match(entry, query, expression) ?: continue
            if (found.size == limit && hit.score >= found.last().second) continue
            val term = entry.title.substring(hit.offset, hit.offset + hit.length)
            if (term.none { it == '〇' || it.code in 0x3400..0x9FFF || it.code in 0xF900..0xFAFF }) continue
            val previous = found.indexOfFirst { it.first == term }
            if (previous >= 0) {
                if (found[previous].second <= hit.score) continue
                found.removeAt(previous)
            }
            val insert = found.indexOfFirst { it.second > hit.score }
            found.add(if (insert < 0) found.size else insert, term to hit.score)
            if (found.size > limit) found.removeAt(limit)
        }
        return found.map { it.first }
    }

    companion object {
        fun suggestedSubjectIds(value: Any?): List<String> {
            val ids = LinkedHashSet<String>()
            for (raw in Json.list(value)) {
                val item = Json.row(raw)
                val link = item["url"] as? String ?: continue
                if (item["type"] != "movie") continue
                try {
                    val url = java.net.URI(link)
                    val id = SUBJECT_PATH.matchEntire(url.path.orEmpty())?.groupValues?.get(1) ?: continue
                    if ((item["id"] == null || item["id"] == id) && url.scheme?.lowercase(Locale.ROOT) == "https" && url.host?.lowercase(Locale.ROOT) == "movie.douban.com" && url.userInfo.isNullOrEmpty()) ids.add(id)
                } catch (_: Exception) { /* Ignore invalid identity hints. */ }
                if (ids.size >= 8) break
            }
            return ids.toList()
        }

        private val SUBJECT_PATH = Regex("^/subject/(\\d{1,16})/?$")
        private val KEY = Regex("^[a-z0-9]{2,160}$")
        private val ASCII = Regex("^[a-z0-9]$", RegexOption.IGNORE_CASE)
        private val INITIALS_QUERY = Regex("^[a-z0-9]{2,100}$")
        private val QUERY_SEPARATORS = Regex("[\\s'’]+")
        private val INVISIBLE = Regex("[\\u200B-\\u200F\\u202A-\\u202E\\u2060\\uFEFF]")

        fun initialQuery(value: String): String? {
            val query = Normalizer.normalize(value, Normalizer.Form.NFKC).replace(QUERY_SEPARATORS, "").lowercase(Locale.ROOT).replace('ü', 'v')
            return query.takeIf { INITIALS_QUERY.matches(it) && it.any { letter -> letter in 'a'..'z' } }
        }

        // Ideographic zero is a letter number, so isLetterOrDigit alone drops it from years.
        private fun isTitleCharacter(code: Int) = code == '〇'.code || Character.isLetterOrDigit(code)

        fun titleCharacters(title: String): List<String> {
            val normalized = INVISIBLE.replace(Normalizer.normalize(title, Normalizer.Form.NFKC), "")
            val characters = ArrayList<String>()
            var at = 0
            while (at < normalized.length) {
                val code = Character.codePointAt(normalized, at)
                val size = Character.charCount(code)
                if (isTitleCharacter(code)) characters.add(normalized.substring(at, at + size))
                at += size
            }
            return characters
        }
    }
}
