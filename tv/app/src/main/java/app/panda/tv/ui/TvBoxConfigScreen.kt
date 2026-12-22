package app.panda.tv.ui

import android.content.Context
import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import app.panda.tv.model.Copy
import app.panda.tv.tvbox.BUILTIN_DRPY_ID
import app.panda.tv.tvbox.CctvChannels
import app.panda.tv.tvbox.QrCodeRenderer
import app.panda.tv.tvbox.TvBoxLanServer
import app.panda.tv.tvbox.TvBoxStoreState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class TvBoxConfigScreen(ctx: Context, nav: Navigator) : Screen(ctx, nav) {
    override val chromeFocusKey = "tvbox"
    override val showTopBar = false
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val manager = nav.app.tvBox
    private val m = Theme.metrics(ctx)
    private val root = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(Theme.INK_950)
        setPadding(m.pageH, m.safeV, m.pageH, m.safeV)
    }
    private val qrImage = ImageView(ctx).apply {
        scaleType = ImageView.ScaleType.FIT_CENTER
        setBackgroundColor(Color.WHITE)
        setPadding(Theme.dp(ctx, 8), Theme.dp(ctx, 8), Theme.dp(ctx, 8), Theme.dp(ctx, 8))
        contentDescription = "手机管理配对二维码"
        visibility = View.GONE
    }
    private val address = Theme.label(ctx, sp = 14f, color = Theme.BAMBOO_400, maxLines = 2).apply {
        gravity = Gravity.CENTER
        setPadding(0, Theme.dp(ctx, 10), 0, 0)
    }
    private val pairingStatus = Theme.label(ctx, sp = 12f, color = Theme.PAPER_70, maxLines = 3).apply {
        gravity = Gravity.CENTER
        setPadding(0, Theme.dp(ctx, 8), 0, Theme.dp(ctx, 12))
    }
    private val pairingAction = Theme.pillButton(ctx, "重试连接", padH = 16, padV = 9).apply {
        id = View.generateViewId()
        tag = "phone-management"
        setOnClickListener { managePairing() }
    }
    private val back = Theme.pillButton(ctx, Copy.Action.BACK, icon = TvIcon.BACK, padH = 16, padV = 9).apply {
        id = View.generateViewId()
        tag = "back"
        setOnClickListener { nav.back() }
    }
    private val routeList = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, 0, Theme.dp(ctx, 14), 0)
    }
    private val noEnabledRoutes = Theme.label(ctx, "启用至少一条线路即可播放", sp = 12f, color = Theme.PAPER_70).apply {
        visibility = View.GONE
        setPadding(0, 0, 0, Theme.dp(ctx, 8))
    }
    private var routeSubscription: (() -> Unit)? = null
    private var liveSubscription: (() -> Unit)? = null
    private var pluginSubscription: (() -> Unit)? = null
    private var pairingObserver: Job? = null
    private var routeChange: Job? = null
    private var pairingChange: Job? = null
    private var pendingRefresh: Job? = null
    private var pendingPlugins: Map<String, Int> = emptyMap()
    override val view: View get() = root

    init {
        val header = LinearLayout(ctx).apply { gravity = Gravity.CENTER_VERTICAL }
        header.addView(Theme.label(ctx, "线路与直播", sp = 21f, bold = true), LinearLayout.LayoutParams(0, -2, 1f))
        header.addView(back)
        root.addView(header)
        root.addView(divider(Theme.LINE_2), LinearLayout.LayoutParams(-1, Theme.dp(ctx, 1)).apply {
            topMargin = Theme.dp(ctx, 12)
            bottomMargin = Theme.dp(ctx, 14)
        })
        val columns = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL }
        val routeColumn = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            val scroll = Theme.focusScrollView(ctx).apply {
                isFocusable = false
                isVerticalScrollBarEnabled = true
                isScrollbarFadingEnabled = false
                Theme.configureScrollView(ctx, this)
                addView(routeList)
            }
            addView(scroll, LinearLayout.LayoutParams(-1, 0, 1f))
        }
        columns.addView(routeColumn, LinearLayout.LayoutParams(0, -1, 1f))
        columns.addView(divider(), LinearLayout.LayoutParams(Theme.dp(ctx, 1), -1).apply {
            leftMargin = Theme.dp(ctx, 16)
            rightMargin = Theme.dp(ctx, 16)
        })
        val qrColumn = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            addSectionHeading("手机管理")
            addView(qrImage, LinearLayout.LayoutParams(Theme.dp(ctx, 166), Theme.dp(ctx, 166)))
            addView(address)
            addView(pairingStatus, LinearLayout.LayoutParams(-1, -2))
            addView(pairingAction)
        }
        columns.addView(qrColumn, LinearLayout.LayoutParams(Theme.dp(ctx, 230), -2))
        root.addView(columns, LinearLayout.LayoutParams(-1, 0, 1f))
        pairingAction.nextFocusUpId = back.id
        back.nextFocusLeftId = pairingAction.id
    }

    override fun saveRoute(): Bundle = Bundle().apply { putString("page", "tvbox") }

    override fun onShown() {
        if (routeSubscription == null) {
            routeSubscription = manager.routeStore.subscribe {
                scope.launch {
                    if (routeSubscription != null) {
                        val state = manager.routeStore.get()
                        renderRoutes(state)
                        refreshPendingPlugins(state)
                    }
                }
            }
            liveSubscription = manager.liveStore.subscribe {
                scope.launch { if (liveSubscription != null) renderRoutes(manager.routeStore.get()) }
            }
            pluginSubscription = manager.subscribePluginChanges {
                scope.launch { if (pluginSubscription != null) refreshPendingPlugins(manager.routeStore.get()) }
            }
            pairingObserver = scope.launch {
                manager.phoneManagementAccess.collectLatest(::renderPairing)
            }
        }
        val state = manager.routeStore.get()
        renderRoutes(state)
        refreshPendingPlugins(state)
        if (manager.phoneManagementAccess.value == null) updatePairing()
    }

    override fun onHidden() {
        routeSubscription?.invoke()
        routeSubscription = null
        liveSubscription?.invoke()
        liveSubscription = null
        pluginSubscription?.invoke()
        pluginSubscription = null
        pendingRefresh?.cancel()
        pendingRefresh = null
        pairingObserver?.cancel()
        pairingObserver = null
    }

    override fun onDestroy() {
        onHidden()
        scope.cancel()
    }

    private fun divider(color: Int = Theme.LINE) = View(ctx).apply { setBackgroundColor(color) }

    private fun LinearLayout.addSectionHeading(title: String) {
        addView(Theme.label(ctx, title, sp = 17f, bold = true))
        addView(divider(), LinearLayout.LayoutParams(-1, Theme.dp(ctx, 1)).apply {
            topMargin = Theme.dp(ctx, 9)
            bottomMargin = Theme.dp(ctx, 9)
        })
    }

    private fun refreshPendingPlugins(state: TvBoxStoreState) {
        pendingRefresh?.cancel()
        pendingRefresh = scope.launch {
            val counts = withContext(Dispatchers.IO) {
                state.routes.associate { it.id to manager.pendingPluginCount(it) }
            }
            if (counts != pendingPlugins) {
                pendingPlugins = counts
                if (routeSubscription != null) renderRoutes(manager.routeStore.get())
            }
        }
    }

    private fun renderRoutes(state: TvBoxStoreState) {
        val focused = focusKey(root.findFocus())
        noEnabledRoutes.visibility = if (state.enabledRouteOrder.isEmpty()) View.VISIBLE else View.GONE
        routeList.removeAllViews()
        routeList.addSectionHeading("点播线路")
        routeList.addView(noEnabledRoutes)
        val rows = mutableListOf(addRouteRow(BUILTIN_DRPY_ID, "内置 DRPY 线路", state.drpyEnabled, state.enabledRouteOrder, 0))
        rows.add(addRouteRow(null, "内置第三方片源", state.builtInEnabled, state.enabledRouteOrder, 0))
        state.routes.forEach { route ->
            rows.add(addRouteRow(route.id, route.name, route.enabled, state.enabledRouteOrder, pendingPlugins[route.id] ?: 0))
        }
        routeList.addView(View(ctx), LinearLayout.LayoutParams(-1, Theme.dp(ctx, 15)))
        routeList.addSectionHeading("直播源")
        val live = manager.liveStore.get()
        for (entry in live.sources) {
            val active = entry.id == live.activeSource()?.id
            val refresh = active && entry.id != CctvChannels.ID
            val action = when {
                refresh -> "刷新"
                active -> "使用中"
                else -> "切换"
            }
            val label = if (refresh) "${entry.name}  ·  使用中" else entry.name
            rows.add(listOf(addSourceRow(label, action, !active, "live:${entry.id}") {
                if (active && !refresh) nav.openLive() else changeLive(entry.id, refresh)
            }))
        }
        val first = rows.first().last()
        back.nextFocusDownId = first.id
        pairingAction.nextFocusLeftId = first.id
        rows.forEachIndexed { rowIndex, rowButtons ->
            val prevRow = rows.getOrNull(rowIndex - 1)
            val nextRow = rows.getOrNull(rowIndex + 1)
            rowButtons.forEachIndexed { colIndex, button ->
                val isLast = colIndex == rowButtons.lastIndex
                button.nextFocusUpId = when {
                    prevRow == null -> back.id
                    isLast -> prevRow.last().id
                    else -> prevRow.first().id
                }
                button.nextFocusDownId = when {
                    nextRow == null -> button.id
                    isLast -> nextRow.last().id
                    else -> nextRow.first().id
                }
                button.nextFocusLeftId = rowButtons.getOrNull(colIndex - 1)?.id ?: button.id
                button.nextFocusRightId = rowButtons.getOrNull(colIndex + 1)?.id ?: pairingAction.id
            }
        }
        val allButtons = rows.flatten()
        val fallbackKey = focused?.takeIf { it.startsWith("route-primary:") }
            ?.removePrefix("route-primary:")
            ?.let { "route:$it" }
        val previous = allButtons.firstOrNull { it.tag == focused }
            ?: fallbackKey?.let { key -> allButtons.firstOrNull { it.tag == key } }
        if (previous != null) previous.requestFocus()
        else if (pendingFocus == null && (!root.hasFocus() || focused?.startsWith("route") == true)) first.requestFocus()
    }

    private fun addRouteRow(
        id: String?,
        name: String,
        enabled: Boolean,
        order: List<String?>,
        pendingPluginCount: Int,
    ): List<View> {
        val pos = if (enabled) order.indexOf(id) else -1
        val tags = buildList {
            if (pos == 0) add("首选") else if (pos > 0) add("第${pos + 1}顺位")
            if (pendingPluginCount > 0) add("待授权插件")
        }
        val label = if (tags.isEmpty()) name else "$name  ·  ${tags.joinToString("  ·  ")}"
        val buttons = mutableListOf<View>()
        if (enabled && pos > 0) {
            buttons.add(Theme.pillButton(ctx, "设为首选", primary = false, padH = 14, padV = 7, sp = 13f).apply {
                this.id = View.generateViewId()
                tag = "route-primary:${id.orEmpty()}"
                contentDescription = "将 $name 设为首选"
                setOnClickListener { promoteRoute(id) }
            })
        }
        val action = if (enabled) "停用" else "启用"
        val toggle = Theme.pillButton(ctx, action, primary = !enabled, padH = 14, padV = 7, sp = 13f).apply {
            this.id = View.generateViewId()
            tag = "route:${id.orEmpty()}"
            contentDescription = "$action $name"
            setOnClickListener { setEnabled(id, !enabled) }
        }
        buttons.add(toggle)
        val row = LinearLayout(ctx).apply {
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = Theme.dp(ctx, 46)
            setPadding(0, Theme.dp(ctx, 6), Theme.dp(ctx, 4), Theme.dp(ctx, 6))
            addView(Theme.label(ctx, label, sp = 14f), LinearLayout.LayoutParams(0, -2, 1f).apply {
                rightMargin = Theme.dp(ctx, 10)
            })
            buttons.forEachIndexed { index, button ->
                addView(button, LinearLayout.LayoutParams(-2, -2).apply {
                    if (index > 0) leftMargin = Theme.dp(ctx, 8)
                })
            }
        }
        if (routeList.getChildAt(routeList.childCount - 1) is LinearLayout) {
            routeList.addView(divider(), LinearLayout.LayoutParams(-1, Theme.dp(ctx, 1)))
        }
        routeList.addView(row, LinearLayout.LayoutParams(-1, -2))
        return buttons
    }

    private fun changeLive(id: String, refresh: Boolean) {
        if (routeChange?.isActive == true) return
        routeChange = scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    if (refresh) checkNotNull(manager.refreshLiveSource(id)) else manager.liveStore.setActive(id)
                }
                nav.toast(if (refresh) Copy.Live.REFRESHED else "已切换直播源")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                nav.toast(Copy.Live.SOURCE_UNAVAILABLE)
            }
        }
    }

    private fun addSourceRow(name: String, action: String, primary: Boolean, key: String, onClick: () -> Unit): View {
        val toggle = Theme.pillButton(ctx, action, primary = primary, padH = 14, padV = 7, sp = 13f).apply {
            this.id = View.generateViewId()
            tag = key
            contentDescription = "$action $name"
            setOnClickListener { onClick() }
        }
        val row = LinearLayout(ctx).apply {
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = Theme.dp(ctx, 46)
            setPadding(0, Theme.dp(ctx, 6), Theme.dp(ctx, 4), Theme.dp(ctx, 6))
            addView(Theme.label(ctx, name, sp = 14f), LinearLayout.LayoutParams(0, -2, 1f).apply {
                rightMargin = Theme.dp(ctx, 10)
            })
            addView(toggle)
        }
        if (routeList.getChildAt(routeList.childCount - 1) is LinearLayout) {
            routeList.addView(divider(), LinearLayout.LayoutParams(-1, Theme.dp(ctx, 1)))
        }
        routeList.addView(row, LinearLayout.LayoutParams(-1, -2))
        return toggle
    }

    private fun setEnabled(id: String?, enabled: Boolean) {
        if (routeChange?.isActive == true) return
        routeChange = scope.launch {
            try {
                withContext(Dispatchers.IO) { manager.setRouteEnabled(id, enabled) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                nav.toast(error.message ?: Copy.Extra.SAVE_ERROR)
            }
        }
    }

    private fun promoteRoute(id: String?) {
        if (routeChange?.isActive == true) return
        routeChange = scope.launch {
            try {
                withContext(Dispatchers.IO) { manager.promoteRoute(id) }
                nav.toast("已设为首选")
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                nav.toast(error.message ?: Copy.Extra.SAVE_ERROR)
            }
        }
    }

    private suspend fun renderPairing(access: TvBoxLanServer.ManagementAccess?) {
        (pairingAction.getChildAt(0) as TextView).text = if (access == null) "重试连接" else "重新配对"
        address.text = access?.address.orEmpty()
        address.visibility = if (access == null) View.GONE else View.VISIBLE
        pairingStatus.text = if (access == null) "手机管理暂不可用，请检查电视的局域网连接"
            else "手机连接同一网络后扫码，可上传 DRPY 的 JS 文件、管理线路与直播源。"
        val bitmap = access?.let { withContext(Dispatchers.Default) { QrCodeRenderer.render(it.pairingUrl, 480) } }
        qrImage.setImageBitmap(bitmap)
        qrImage.visibility = if (bitmap == null) View.GONE else View.VISIBLE
    }

    private fun managePairing() {
        if (manager.phoneManagementAccess.value == null) updatePairing()
        else nav.confirm("重新配对后，已授权的手机需要重新扫码。", "重新配对") { updatePairing(reset = true) }
    }

    private fun updatePairing(reset: Boolean = false) {
        if (pairingChange?.isActive == true) return
        pairingChange = scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    if (reset) manager.resetPhoneManagementPairing() else manager.startPhoneManagement()
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                nav.toast(error.message ?: Copy.Extra.SAVE_ERROR)
            }
        }
    }
}
