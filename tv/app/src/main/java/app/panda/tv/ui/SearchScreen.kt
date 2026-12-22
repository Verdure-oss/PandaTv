package app.panda.tv.ui

import android.content.Context
import android.graphics.Color
import android.text.Editable
import android.text.InputFilter
import android.text.TextUtils
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.leanback.widget.BaseGridView
import androidx.recyclerview.widget.RecyclerView
import app.panda.tv.data.TitleSearchIndex
import app.panda.tv.model.Copy
import app.panda.tv.model.MediaItem
import app.panda.tv.model.MediaType
import app.panda.tv.model.StateAction
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class SearchScreen(
    ctx: Context,
    nav: Navigator,
    saved: android.os.Bundle? = null,
    initialQuery: String? = null,
) : Screen(ctx, nav) {
    override val chromeFocusKey = "search"
    override val showTopBar = false

    private val m = Theme.metrics(ctx)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val root = Theme.headerFirstColumn(ctx).apply {
        clipChildren = true
    }
    private val headerWrap = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(Theme.INK_950)
        clipChildren = false
        clipToPadding = false
        layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }
    private val input = EditText(ctx).apply {
        id = View.generateViewId()
        hint = Copy.Extra.SEARCH_INITIALS_PLACEHOLDER
        setHintTextColor(Theme.PAPER_52)
        setTextColor(Theme.PAPER_100)
        setTextSize(TypedValue.COMPLEX_UNIT_PX, Theme.textPx(ctx, 17f))
        isSingleLine = true
        filters = arrayOf(InputFilter.LengthFilter(100))
        Theme.applyTypeface(this)
        // Search uses the in-app D-pad keyboard below the field. Do not let a TV ROM
        // replace it with its vendor/system IME when the field receives focus.
        showSoftInputOnFocus = false
        imeOptions = EditorInfo.IME_ACTION_SEARCH
        isFocusable = true
        isFocusableInTouchMode = true
        setPadding(Theme.dp(ctx, 45), Theme.dp(ctx, 11), Theme.dp(ctx, 18), Theme.dp(ctx, 11))
        background = Theme.focusBox(ctx, Theme.INK_900, Theme.INK_850, Theme.LINE_2, Theme.BAMBOO_400, radiusDp = 12)
    }
    private val clearInput = Theme.pillButton(ctx, Copy.Action.CLEAR_INPUT, padH = 15, padV = 10, sp = 14f, quiet = true).apply {
        visibility = View.INVISIBLE
        setOnClickListener {
            input.requestFocus()
            editingSavedQuery = null
            input.text.clear()
        }
    }
    private val suggestions = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private val discoveryList = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
    private val discoveryScroll = Theme.focusScrollView(ctx).apply {
        isFocusable = false
        isVerticalScrollBarEnabled = false
        descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
        clipToPadding = false
        Theme.configureScrollView(ctx, this)
        addView(discoveryList, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }

    private val typeFilterRow = Theme.horizontalGrid(ctx).apply {
        setItemSpacing(Theme.dp(ctx, 10))
        setOnKeyInterceptListener { event ->
            event.action == KeyEvent.ACTION_DOWN && event.keyCode == KeyEvent.KEYCODE_DPAD_UP && input.requestFocus()
        }
    }
    private val typeFilterFrame = Theme.framedHorizontalRow(
        ctx,
        typeFilterRow,
        rowHeightPx = Theme.dp(ctx, 46),
        padTopPx = Theme.dp(ctx, 2),
        padBottomPx = Theme.dp(ctx, 8),
    ).apply {
        visibility = View.GONE
        // A short filter row should stay anchored even when the last type gains focus.
        typeFilterRow.setWindowAlignment(BaseGridView.WINDOW_ALIGN_BOTH_EDGE)
        typeFilterRow.setWindowAlignmentPreferKeyLineOverHighEdge(false)
    }

    private val bodyBox = FrameLayout(ctx).apply {
        clipChildren = true
        clipToPadding = true
    }
    private val resultsGrid = Theme.verticalGrid(ctx, bodyBox).apply {
        setHorizontalSpacing(m.gridGapH)
        setVerticalSpacing(m.gridGapV)
        setPadding(m.pageH, Theme.dp(ctx, 12), m.pageH, Theme.dp(ctx, 40))
        Theme.bindGridHeaderNavigation(this, columns = 6, onReachEnd = ::onGridEnd) {
            if (typeFilterFrame.visibility == View.VISIBLE) typeFilterRow else input
        }
    }

    private val searchFooter = PosterPageFooter(ctx, resultsGrid) {
        completedQuery?.let { submit(it, remember = false, filter = activeTypeFilter, position = resultsGrid.selectedPosition) }
    }
    private var incomplete = false

    private fun onGridEnd(position: Int, isNewPress: Boolean) {
        if (incomplete) searchFooter.onGridEnd(position, isNewPress) {}
    }

    private var hotTerms: List<String> = emptyList()
    private var displayedSearches: List<String>? = null
    private var allResults: List<MediaItem> = emptyList()
    private var filteredResults: List<MediaItem> = emptyList()
    private var activeTypeFilter: MediaType? = null
    private var suggestJob: Job? = null
    private var searchJob: Job? = null
    private var searchGeneration = 0
    private var destroyed = false
    private var keyboardShown = false
    private var editingKeypad = false
    private var keypad: ViewGroup? = null
    private var completedQuery: String? = null
    private var editingSavedQuery: String? = null
    private var searchError: Throwable? = null
    private var restoringQuery = false
    private val typeFilterAdapter = TypeFilterAdapter()
    private val resultAdapter = ResultAdapter()

    override val view: View get() = root

    override fun saveRoute() = super.saveRoute().apply {
        putString("query", input.text.toString().take(100))
        putBoolean("results", !keyboardShown && completedQuery != null || searchJob?.isActive == true)
        putString("type", activeTypeFilter?.wire)
        putInt("position", resultsGrid.selectedPosition)
    }

    init {
        buildHeader()
        typeFilterRow.adapter = typeFilterAdapter
        resultsGrid.adapter = resultAdapter
        headerWrap.addView(typeFilterFrame)
        root.addView(headerWrap)
        root.addView(bodyBox, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(searchFooter)
        showDiscovery()
        loadHot()
        val query = initialQuery?.trim()?.takeIf { it.isNotEmpty() } ?: saved?.getString("query").orEmpty()
        if (query.isNotEmpty()) {
            input.setText(query)
            input.setSelection(input.text.length)
            if (!initialQuery.isNullOrBlank()) {
                submit(input.text.toString(), remember = true)
            } else if (saved?.getBoolean("results") == true) {
                submit(input.text.toString(), remember = false,
                    filter = MediaType.fromWire(saved.getString("type")), position = saved.getInt("position", 0))
            }
        }
        input.post {
            input.requestFocus()
            hideIme()
        }
    }

    override fun onShown() {
        if (displayedSearches != null && displayedSearches != nav.app.userStore.get().searches) {
            showDiscovery(showPad = keyboardShown)
        }
    }

    override fun onDestroy() {
        destroyed = true
        suggestJob?.cancel()
        searchJob?.cancel()
        scope.cancel()
    }

    override fun onBackPressed(): Boolean {
        if (!keyboardShown || (!editingKeypad && keypad?.hasFocus() != true)) return false
        val saved = editingSavedQuery
        searchGeneration++
        searchJob?.cancel()
        suggestJob?.cancel()
        editingSavedQuery = null
        editingKeypad = false
        restoringQuery = true
        if (saved != null) {
            input.setText(saved)
            input.setSelection(input.text.length)
        }
        restoringQuery = false
        suggestions.removeAllViews()
        if (saved == null) showDiscovery(showPad = false)
        else {
            val failure = searchError
            if (failure == null) applyTypeFilter(focusGrid = false) else showSearchError(saved, failure)
        }
        input.requestFocus()
        hideIme()
        return true
    }

    private fun buildHeader() {
        val bar = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            clipChildren = false
            clipToPadding = false
            setPadding(m.pageH, m.safeV + Theme.dp(ctx, 4), m.pageH, Theme.dp(ctx, 16))
        }
        bar.addView(Theme.pillButton(ctx, Copy.Action.BACK, icon = TvIcon.BACK, padH = 14, padV = 10, sp = 14f, quiet = true).apply {
            setOnClickListener { nav.back() }
        })
        input.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEARCH || actionId == EditorInfo.IME_ACTION_DONE) {
                val q = input.text.toString().trim()
                if (q.isNotEmpty()) {
                    submit(q)
                    true
                } else false
            } else false
        }
        input.setOnKeyListener { _, keyCode, event ->
            when (keyCode) {
                KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER, KeyEvent.KEYCODE_DPAD_CENTER -> {
                    if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                        val query = input.text.toString().trim()
                        if (keyboardShown && query.isNotEmpty()) submit(query) else openKeyboard()
                    }
                    true
                }
                KeyEvent.KEYCODE_DPAD_DOWN -> keyboardShown && event.action == KeyEvent.ACTION_DOWN &&
                    keypad?.findViewWithTag<View>("pad:A")?.requestFocus() == true
                KeyEvent.KEYCODE_DPAD_RIGHT -> event.action == KeyEvent.ACTION_DOWN &&
                    input.selectionStart == input.text.length && clearInput.isShown && clearInput.requestFocus()
                else -> false
            }
        }
        input.setOnClickListener { openKeyboard() }
        input.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                clearInput.visibility = if (s.isNullOrEmpty()) View.INVISIBLE else View.VISIBLE
                if (restoringQuery) return
                val q = s?.toString()?.trim().orEmpty()
                suggestJob?.cancel()
                suggestions.removeAllViews()
                if (q.isEmpty()) {
                    if (editingKeypad && editingSavedQuery != null) return
                    resetSearch()
                    return
                }
                if (!keyboardShown) openKeyboard(focusPad = false)
                suggestJob = scope.launch {
                    delay(260L)
                    val titles = runCatching {
                        if (TitleSearchIndex.initialQuery(q) != null || q.matches(Regex("[a-zA-Z0-9]"))) nav.app.douban.titleHints(q)
                        else nav.app.douban.suggest(q).map { it.title }
                    }.getOrNull() ?: return@launch
                    if (destroyed || !keyboardShown || input.text.toString().trim() != q) return@launch
                    if (titles.isNotEmpty()) {
                        addTerms(suggestions, "相关片名", titles, columns = 2)
                        discoveryScroll.scrollTo(0, 0)
                        Theme.reveal(suggestions, Theme.dp(ctx, 4))
                    }
                }
            }
        })
        val field = FrameLayout(ctx).apply {
            addView(input, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            val size = Theme.dp(ctx, 19)
            addView(TvIconView(ctx, TvIcon.SEARCH, Theme.PAPER_70), FrameLayout.LayoutParams(size, size, Gravity.CENTER_VERTICAL).apply {
                leftMargin = Theme.dp(ctx, 16)
            })
        }
        bar.addView(field, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
            leftMargin = Theme.dp(ctx, 16)
            rightMargin = Theme.dp(ctx, 12)
        })
        bar.addView(clearInput)
        headerWrap.addView(bar)
    }

    private fun hideIme() {
        val imm = ctx.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(input.windowToken, 0)
    }

    private fun openKeyboard(focusPad: Boolean = true) {
        hideIme()
        if (!keyboardShown) {
            searchGeneration++
            searchJob?.cancel()
            editingSavedQuery = completedQuery
            suggestions.removeAllViews()
        }
        editingKeypad = true
        if (!keyboardShown) showDiscovery(focusPad)
        else if (focusPad) keypad?.findViewWithTag<View>("pad:A")?.requestFocus()
    }

    private fun resetSearch() {
        searchGeneration++
        searchJob?.cancel()
        suggestJob?.cancel()
        allResults = emptyList()
        filteredResults = emptyList()
        activeTypeFilter = null
        completedQuery = null
        editingSavedQuery = null
        searchError = null
        suggestions.removeAllViews()
        typeFilterFrame.visibility = View.GONE
        showDiscovery()
    }

    fun submit(raw: String, remember: Boolean = true, filter: MediaType? = null, position: Int = 0) {
        val q = raw.trim()
        if (q.isEmpty()) {
            resetSearch()
            input.requestFocus()
            return
        }
        if (!keyboardShown && searchJob?.isActive == true && input.text.toString().trim() == q) return
        val refreshing = incomplete && completedQuery == q && !keyboardShown && allResults.isNotEmpty()
        hideIme()
        displayedSearches = null
        if (!refreshing && (bodyBox.hasFocus() || typeFilterFrame.hasFocus())) input.requestFocus()
        keyboardShown = false
        editingKeypad = false
        keypad = null
        editingSavedQuery = null
        searchError = null
        suggestJob?.cancel()
        suggestions.removeAllViews()
        if (remember) nav.saveUser(StateAction.AddSearch(q))
        searchJob?.cancel()
        val generation = ++searchGeneration
        if (refreshing) {
            searchFooter.show(Copy.Extra.LOADING)
        } else {
            completedQuery = null
            activeTypeFilter = null
            incomplete = false
            searchFooter.show()
            typeFilterFrame.visibility = View.GONE
            bodyBox.removeAllViews()
            bodyBox.addView(Theme.loadingBox(ctx))
        }
        val data = nav.app.douban
        searchJob = scope.launch {
            try {
                val result = awaitScreenRequest(scope) { data.searchResults(q) }
                if (destroyed || generation != searchGeneration || input.text.toString().trim() != q) return@launch
                val selected = if (refreshing) activeTypeFilter else filter
                val restore = if (refreshing) resultsGrid.selectedPosition else position
                incomplete = result.incomplete
                allResults = result.items
                completedQuery = q
                activeTypeFilter = selected?.takeIf { type -> allResults.any { it.type == type } }
                applyTypeFilter(focusGrid = true)
                if (restore in filteredResults.indices) resultsGrid.selectedPosition = restore
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (t: Throwable) {
                if (!destroyed && generation == searchGeneration && input.text.toString().trim() == q) {
                    if (refreshing) {
                        searchFooter.show(Copy.Search.PARTIAL, retryable = true)
                        nav.toast(Copy.errorText(t))
                        return@launch
                    }
                    completedQuery = q
                    allResults = emptyList()
                    searchError = t
                    showSearchError(q, t)
                }
            }
        }
    }

    private fun applyTypeFilter(focusGrid: Boolean) {
        displayedSearches = null
        keyboardShown = false
        keypad = null
        val presentTypes = MediaType.entries.filter { tp -> allResults.any { it.type == tp } }
        if (presentTypes.size > 1) {
            val choices: List<MediaType?> = listOf(null) + presentTypes
            typeFilterAdapter.setChoices(choices, activeTypeFilter) { picked ->
                activeTypeFilter = picked
                applyTypeFilter(focusGrid = false)
            }
            typeFilterFrame.visibility = View.VISIBLE
        } else {
            typeFilterFrame.visibility = View.GONE
        }

        filteredResults = if (activeTypeFilter == null) allResults else allResults.filter { it.type == activeTypeFilter }
        searchFooter.show(Copy.Search.PARTIAL.takeIf { incomplete }, retryable = incomplete)
        if (filteredResults.isEmpty()) {
            bodyBox.removeAllViews()
            bodyBox.addView(Theme.emptyOrErrorBox(ctx, Copy.Search.EMPTY))
        } else {
            resultsGrid.stopScroll()
            resultsGrid.scrollToPosition(0)
            resultAdapter.notifyDataSetChanged()
            if (resultsGrid.parent != bodyBox) {
                bodyBox.removeAllViews()
                bodyBox.addView(resultsGrid, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
                Theme.reveal(resultsGrid)
            }
            if (focusGrid) resultsGrid.post { if (resultsGrid.isShown && !keyboardShown && root.hasFocus()) resultsGrid.requestFocus() }
        }
    }

    private fun showSearchError(query: String, error: Throwable) {
        displayedSearches = null
        keyboardShown = false
        keypad = null
        bodyBox.removeAllViews()
        bodyBox.addView(Theme.emptyOrErrorBox(ctx, Copy.errorText(error), Copy.Action.RETRY) { submit(query) })
    }

    private fun loadHot() {
        scope.launch {
            val loaded = runCatching { nav.app.douban.hotSearches() }.getOrNull() ?: return@launch
            if (!destroyed) {
                hotTerms = loaded
                if (displayedSearches != null && !discoveryList.hasFocus()) renderTerms()
            }
        }
    }

    private fun showDiscovery(focusPad: Boolean = false, showPad: Boolean = true) {
        searchFooter.show()
        val focusedKey = keypad?.findFocus()?.tag as? String
        keyboardShown = showPad
        typeFilterFrame.visibility = View.GONE
        bodyBox.removeAllViews()
        (discoveryScroll.parent as? ViewGroup)?.removeView(discoveryScroll)
        val body = LinearLayout(ctx).apply {
            clipChildren = false
            clipToPadding = false
            setPadding(m.pageH, Theme.dp(ctx, 14), m.pageH, m.safeV)
        }
        bodyBox.addView(body, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val keyboard = if (showPad) buildKeypad() else null
        keypad = keyboard
        if (keyboard != null) {
            body.addView(keyboard, LinearLayout.LayoutParams((m.innerW * .405f).toInt(), ViewGroup.LayoutParams.WRAP_CONTENT))
            body.addView(Theme.hairline(ctx), LinearLayout.LayoutParams(1, ViewGroup.LayoutParams.MATCH_PARENT).apply {
                leftMargin = Theme.dp(ctx, 28)
                rightMargin = Theme.dp(ctx, 28)
            })
        }
        body.addView(discoveryScroll, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
        renderTerms()
        discoveryScroll.scrollTo(0, 0)
        val focusTag = focusedKey ?: if (focusPad) "pad:A" else null
        if (keyboard != null && focusTag != null) keyboard.post {
            if (!destroyed && keypad === keyboard) keyboard.findViewWithTag<View>(focusTag)?.requestFocus()
        }
    }

    private fun renderTerms() {
        discoveryList.removeAllViews()
        discoveryList.addView(suggestions)
        val recent = nav.app.userStore.get().searches
        displayedSearches = recent
        if (recent.isNotEmpty()) addTerms(discoveryList, Copy.Search.RECENT, recent, columns = 3, recent = true)
        if (hotTerms.isNotEmpty()) addTerms(discoveryList, Copy.Search.HOT, hotTerms, columns = 2, ranked = true)
        if (recent.isEmpty() && hotTerms.isEmpty()) {
            val titles = MediaType.entries.mapNotNull { nav.app.douban.channelPreview(it)?.title }.distinct()
            if (titles.isNotEmpty()) addTerms(discoveryList, "频道精选", titles, columns = 2)
        }
    }

    private fun addTerms(parent: LinearLayout, title: String, terms: List<String>, columns: Int,
                         recent: Boolean = false, ranked: Boolean = false) {
        val section = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, 0, 0, Theme.dp(ctx, 16))
        }
        val trailing = when {
            recent -> Theme.pillButton(ctx, Copy.Action.CLEAR, icon = TvIcon.TRASH, padH = 10, padV = 4, sp = 12f, quiet = true).apply {
                setOnClickListener {
                    nav.confirm(Copy.SettingsCopy.CLEAR_SEARCHES_TITLE, Copy.Action.CLEAR, destructive = true) {
                        nav.saveUser(StateAction.ClearSearches) {
                            if (!destroyed && displayedSearches != null) {
                                input.requestFocus()
                                renderTerms()
                            }
                        }
                    }
                }
            }
            ranked -> Theme.label(ctx, Copy.Extra.HOT_SEARCH_SOURCE, sp = 12f, color = Theme.PAPER_52)
            else -> null
        }
        section.addView(Theme.sectionHeader(ctx, title, 0, Theme.dp(ctx, 9), trailing))
        for ((rowIndex, group) in terms.chunked(columns).withIndex()) {
            val line = LinearLayout(ctx)
            for ((column, term) in group.withIndex()) {
                val index = rowIndex * columns + column
                val button = LinearLayout(ctx).apply {
                    gravity = Gravity.CENTER_VERTICAL
                    isFocusable = true
                    isFocusableInTouchMode = true
                    setPadding(Theme.dp(ctx, 10), 0, Theme.dp(ctx, 10), 0)
                    background = Theme.focusBox(ctx, if (recent) Theme.FILL else Color.TRANSPARENT,
                        Theme.PAPER_50, normalStroke = 0, focusedStroke = 0, radiusDp = 9)
                    setOnClickListener {
                        input.requestFocus()
                        restoringQuery = true
                        input.setText(term)
                        input.setSelection(input.text.length)
                        restoringQuery = false
                        submit(input.text.toString())
                    }
                }
                val accent = if (index < 3) Theme.BAMBOO_300 else Theme.PAPER_52
                val rank = if (ranked) Theme.label(ctx, (index + 1).toString(), sp = 14f, color = accent, bold = true) else null
                if (rank != null) button.addView(rank, Theme.dp(ctx, 29), ViewGroup.LayoutParams.WRAP_CONTENT)
                val label = Theme.label(ctx, term, sp = if (recent) 13.5f else 15f)
                button.addView(label, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
                button.setOnFocusChangeListener { _, focused ->
                    label.setTextColor(if (focused) Theme.INK_950 else Theme.PAPER_100)
                    rank?.setTextColor(if (focused) Theme.INK_700 else accent)
                }
                line.addView(button, LinearLayout.LayoutParams(0, Theme.dp(ctx, if (recent) 36 else 43), 1f).apply {
                    if (column > 0) leftMargin = Theme.dp(ctx, 8)
                })
            }
            repeat(columns - group.size) { line.addView(View(ctx), LinearLayout.LayoutParams(0, 1, 1f)) }
            section.addView(line, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                bottomMargin = Theme.dp(ctx, 5)
            })
        }
        parent.addView(section)
    }

    private fun buildKeypad(): LinearLayout {
        val pad = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            clipChildren = false
        }
        val rows = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".map { it.toString() }.chunked(6) +
            listOf(listOf("␣", "⌫", Copy.Search.LABEL))
        val gap = Theme.dp(ctx, 8)
        for ((rowIndex, keys) in rows.withIndex()) {
            val line = LinearLayout(ctx).apply { clipChildren = false }
            for ((column, key) in keys.withIndex()) {
                val search = key == Copy.Search.LABEL
                val cell = Theme.optionLabel(ctx, sp = if (search) 14f else 16f, fill = if (search) Theme.BAMBOO_SOFT else Theme.FILL).apply {
                    text = key
                    tag = "pad:$key"
                    if (key == "␣") contentDescription = "空格"
                    if (key == "⌫") contentDescription = "退格"
                    if (rowIndex == 0) setOnKeyListener { _, code, event ->
                        if (code == KeyEvent.KEYCODE_DPAD_UP && event.action == KeyEvent.ACTION_DOWN) input.requestFocus() else false
                    }
                    setOnClickListener {
                        val current = input.text.toString()
                        when (key) {
                            "⌫" -> if (current.isNotEmpty()) input.setText(current.dropLast(Character.charCount(current.codePointBefore(current.length))))
                            "␣" -> input.setText("$current ")
                            Copy.Search.LABEL -> submit(current)
                            else -> input.setText(current + key)
                        }
                        input.setSelection(input.text.length)
                    }
                }
                line.addView(cell, LinearLayout.LayoutParams(0, Theme.dp(ctx, 47), 1f).apply {
                    if (column > 0) leftMargin = gap
                })
            }
            pad.addView(line, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                if (rowIndex > 0) topMargin = gap
            })
        }
        return pad
    }

    private class TypeFilterAdapter : RecyclerView.Adapter<TypeFilterAdapter.VH>() {
        private var choices: List<MediaType?> = emptyList()
        private var active: MediaType? = null
        private var onPick: ((MediaType?) -> Unit)? = null

        fun setChoices(list: List<MediaType?>, selected: MediaType?, pick: (MediaType?) -> Unit) {
            val changed = choices != list
            choices = list
            active = selected
            onPick = pick
            if (changed) notifyDataSetChanged() else notifyItemRangeChanged(0, choices.size)
        }

        override fun getItemCount(): Int = choices.size

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val c = parent.context
            val tv = Theme.optionLabel(c, sp = 13.5f).apply {
                setPadding(Theme.dp(c, 15), Theme.dp(c, 6), Theme.dp(c, 15), Theme.dp(c, 6))
            }
            return VH(tv)
        }

        override fun onBindViewHolder(holder: VH, position: Int) {
            val tp = choices[position]
            val sel = tp == active
            holder.tv.text = if (tp == null) Copy.Channel.ALL else Copy.Nav.of(tp)
            holder.tv.isSelected = sel
            holder.tv.setOnClickListener { onPick?.invoke(tp) }
        }

        class VH(val tv: TextView) : RecyclerView.ViewHolder(tv)
    }

    private inner class ResultAdapter : RecyclerView.Adapter<ResultAdapter.VH>() {
        init {
            setHasStableIds(true)
        }

        override fun getItemId(position: Int): Long = filteredResults[position].id.hashCode().toLong()

        override fun getItemCount(): Int = filteredResults.size
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH = VH(MediaCardView(ctx, wide = false))
        override fun onBindViewHolder(holder: VH, position: Int) {
            val item = filteredResults[position]
            holder.card.bind(nav.app, item)
            holder.card.setOnClickListener { nav.openDetail(item.id) }
        }
        inner class VH(val card: MediaCardView) : RecyclerView.ViewHolder(card)
    }
}
