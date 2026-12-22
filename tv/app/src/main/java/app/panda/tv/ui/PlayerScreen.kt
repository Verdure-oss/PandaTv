package app.panda.tv.ui

import android.app.ActivityManager
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.SeekBar
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem as Media3Item
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.recyclerview.widget.RecyclerView
import app.panda.tv.model.Constants
import app.panda.tv.model.Copy
import app.panda.tv.model.MediaItem
import app.panda.tv.model.PlaySources
import app.panda.tv.model.Playback
import app.panda.tv.model.Quality
import app.panda.tv.model.Rules
import app.panda.tv.model.StateAction
import app.panda.tv.playback.PandaMediaDataSource
import app.panda.tv.playback.PublicMediaScope
import app.panda.tv.playback.ChapterHistory
import app.panda.tv.playback.ChapterMarks
import app.panda.tv.playback.BufferRules
import app.panda.tv.playback.BufferSample
import app.panda.tv.playback.FailureKind
import app.panda.tv.playback.OpeningSeek
import app.panda.tv.playback.RemoteSeekTarget
import app.panda.tv.playback.SwitchBudgetRules
import app.panda.tv.playback.SwitchEvent
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicInteger

internal fun playbackFailureKind(firstFrameRendered: Boolean): FailureKind =
    if (firstFrameRendered) FailureKind.STALL else FailureKind.PROBE

@OptIn(UnstableApi::class)
class PlayerScreen(
    ctx: Context,
    nav: Navigator,
    initialItem: MediaItem,
    initialEpisode: Int,
    restored: android.os.Bundle? = null,
) : Screen(ctx, nav) {
    override fun saveRoute() = super.saveRoute().apply {
        putString("page", "player")
        putString("id", itemId)
        putInt("episode", episode)
        putString("episodeKey", mediaItem?.episodeKey(episode))
        putBoolean("play", playRequested)
        if (playingEpisode == episode && startedPlayback) exoPlayer?.let { putDouble("position", it.currentPosition / 1000.0) }
    }

    override val showTopBar: Boolean = false

    private val m = Theme.metrics(ctx)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val root = FrameLayout(ctx).apply {
        setBackgroundColor(Color.BLACK)
        keepScreenOn = true
    }
    private val surfaceView = SurfaceView(ctx).apply {
        isFocusable = false
        isFocusableInTouchMode = false
    }
    private val videoShutter = View(ctx).apply { setBackgroundColor(Color.BLACK) }
    private val sourceNotice = SourceNoticeView(ctx)
    private var notifiedEpisode: Int? = null
    private val centerSpinner = ProgressBar(ctx).apply {
        indeterminateTintList = android.content.res.ColorStateList.valueOf(Theme.BAMBOO_400)
        visibility = View.VISIBLE
    }
    private val bufferingText = Theme.label(ctx, Copy.Player.PREPARING, sp = 15f, bold = true)
    private val bufferingCard = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(Theme.dp(ctx, 16), Theme.dp(ctx, 8), Theme.dp(ctx, 16), Theme.dp(ctx, 8))
        background = Theme.box(Theme.GLASS_STRONG, Theme.LINE_2, radiusDp = 999, ctx = ctx)
        addView(centerSpinner, LinearLayout.LayoutParams(Theme.dp(ctx, 24), Theme.dp(ctx, 24)).apply {
            rightMargin = Theme.dp(ctx, 10)
        })
        addView(bufferingText)
    }
    private val osdBox = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        visibility = View.GONE
        setPadding(Theme.dp(ctx, 20), Theme.dp(ctx, 10), Theme.dp(ctx, 20), Theme.dp(ctx, 10))
        background = Theme.box(Theme.GLASS_STRONG, Theme.LINE_2, radiusDp = 999, ctx = ctx)
    }
    private val osdIcon = TvIconView(ctx, TvIcon.FORWARD, Theme.PAPER_100).apply {
        val sz = Theme.dp(ctx, 18)
        layoutParams = LinearLayout.LayoutParams(sz, sz).apply { rightMargin = Theme.dp(ctx, 8) }
    }
    private val osdTv = Theme.label(ctx, sp = 15f, color = Theme.PAPER_100, bold = true)

    private val topShade = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        clipChildren = false
        clipToPadding = false
        setPadding(m.pageH, m.safeV + Theme.dp(ctx, 4), m.pageH, Theme.dp(ctx, 38))
        background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(0xCF070908.toInt(), 0x76070908, Color.TRANSPARENT))
    }
    private val titleTv = Theme.label(ctx, sp = 22f, color = Theme.PAPER_50, bold = true)
    private val epTv = Theme.label(ctx, sp = 14f, color = Theme.PAPER_100)

    private val chapterPrefs = ctx.getSharedPreferences("playback-chapters-v1", Context.MODE_PRIVATE)
    private val chapterHistory = ChapterHistory(
        read = { chapterPrefs.getString("observations", null) },
        write = { chapterPrefs.edit().putString("observations", it).apply() },
    )
    private val openingSeek = OpeningSeek()
    private var observedOpening = false
    private var learnedChapters = ChapterMarks()
    private var learnedDurationMs = 0L
    private var manualIntro: Double? = null
    private var manualOutroLength: Double? = null
    private val clearMarks = Theme.pillButton(ctx, "清除片头片尾标记", padH = 12, padV = 8, quiet = true).apply {
        visibility = View.GONE
    }
    private var introSkipped = false
    private var outroSkipped = false

    private val bottomShade = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        clipChildren = false
        clipToPadding = false
        setPadding(m.pageH, Theme.dp(ctx, 52), m.pageH, m.safeV + Theme.dp(ctx, 3))
        background = GradientDrawable(GradientDrawable.Orientation.BOTTOM_TOP, intArrayOf(0xFA070908.toInt(), 0xBF070908.toInt(), Color.TRANSPARENT))
    }
    private val seekBar = TvSeekBar(ctx)
    private val timeTv = Theme.label(ctx, "00:00 / --:--", sp = 13.5f, color = Theme.PAPER_100).apply {
        gravity = Gravity.CENTER_VERTICAL or Gravity.END
        fontFeatureSettings = "tnum"
    }
    private val playPauseBtn = Theme.pillButton(ctx, Copy.Player.PAUSE, primary = true, icon = TvIcon.PAUSE, padH = 20, padV = 9, sp = 14f)
    private val nextBtn = playerControl(Copy.Player.NEXT, TvIcon.NEXT)
    private val episodesBtn = playerControl(Copy.Player.EPISODES, TvIcon.EPISODES)
    private val lineBtn = playerControl(Copy.Extra.LINE, TvIcon.LINE, maxTextWidth = 145)
    private val qualityBtn = playerControl(Copy.Player.QUALITY, TvIcon.QUALITY)
    private val speedBtn = playerControl(Copy.Player.SPEED, TvIcon.SPEED)

    private fun playerControl(label: String, icon: TvIcon, maxTextWidth: Int = 0) = Theme.pillButton(
        ctx, label, icon = icon, padH = if (Theme.fontScale(ctx) > 1f) 9 else 13,
        padV = 9, sp = 14f, maxTextWidthDp = maxTextWidth, quiet = true,
    )

    private val panelScrim = View(ctx).apply {
        visibility = View.GONE
        background = GradientDrawable(GradientDrawable.Orientation.RIGHT_LEFT, intArrayOf(0xB5090B0A.toInt(), 0x1F090B0A))
        setOnClickListener { closePanel() }
    }
    private val sidePanel = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        visibility = View.GONE
        clipChildren = false
        clipToPadding = false
        background = GradientDrawable(GradientDrawable.Orientation.TL_BR, intArrayOf(0xFC1B2521.toInt(), 0xFD101312.toInt(), 0xFD101110.toInt()))
        setPadding(Theme.dp(ctx, 24), m.safeV + Theme.dp(ctx, 6), m.pageH, m.safeV)
    }
    private val sideTitleTv = Theme.label(ctx, sp = 21f, color = Theme.PAPER_50, bold = true)
    private val panelCaption = Theme.label(ctx, sp = 13f, color = Theme.PAPER_70)
    private var panelColumns = 1
    private val sideGrid = Theme.verticalGrid(ctx, sidePanel).apply {
        setNumColumns(1)
        setHorizontalSpacing(Theme.dp(ctx, 7))
        setVerticalSpacing(Theme.dp(ctx, 7))
        setPadding(Theme.dp(ctx, 4), Theme.dp(ctx, 8), Theme.dp(ctx, 4), Theme.dp(ctx, 12))
        clipToPadding = false
        clipChildren = false
        setOnKeyInterceptListener { event ->
            if (event.action != KeyEvent.ACTION_DOWN || panelMode == null) return@setOnKeyInterceptListener false
            val last = (adapter?.itemCount ?: 1) - 1
            val index = selectedPosition.coerceAtLeast(0)
            if (panelMode == Panel.DANMU && danmu.mode != DanmuMode.OFF && index == DanmuMode.entries.size) {
                when (event.keyCode) {
                    KeyEvent.KEYCODE_DPAD_LEFT -> {
                        if (event.repeatCount == 0) stepDanmuSize(-1)
                        return@setOnKeyInterceptListener true
                    }
                    KeyEvent.KEYCODE_DPAD_RIGHT -> {
                        if (event.repeatCount == 0) stepDanmuSize(1)
                        return@setOnKeyInterceptListener true
                    }
                }
            }
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_LEFT -> index % panelColumns == 0
                KeyEvent.KEYCODE_DPAD_RIGHT -> index == last || index % panelColumns == panelColumns - 1
                KeyEvent.KEYCODE_DPAD_UP -> index < panelColumns
                KeyEvent.KEYCODE_DPAD_DOWN -> when {
                    index / panelColumns == last / panelColumns -> true
                    index + panelColumns > last -> { setSelectedPositionSmooth(last); true }
                    else -> false
                }
                else -> false
            }
        }
    }

    private val upNextBox = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        visibility = View.GONE
        clipChildren = false
        clipToPadding = false
        setPadding(Theme.dp(ctx, 20), Theme.dp(ctx, 16), Theme.dp(ctx, 20), Theme.dp(ctx, 16))
        background = Theme.box(Theme.GLASS_STRONG, Theme.LINE_2, radiusDp = 16, ctx = ctx)
    }
    private val upNextLabelTv = Theme.label(ctx, sp = 12f, color = Theme.BAMBOO_400, bold = true)
    private val upNextTitleTv = Theme.label(ctx, sp = 15f, color = Theme.PAPER_100, bold = true, maxLines = 1)
    private val upNextPlayBtn = Theme.pillButton(ctx, Copy.Player.PLAY_NOW, primary = true, padH = 14, padV = 6, sp = 12.5f)
    private val upNextCancelBtn = Theme.pillButton(ctx, Copy.Action.CANCEL, padH = 14, padV = 6, sp = 12.5f)

    private val errorBox = FrameLayout(ctx).apply {
        visibility = View.GONE
        setBackgroundColor(0xE00E0D0B.toInt())
    }

    private val itemId = initialItem.id
    private var mediaItem: MediaItem? = initialItem
    private var episode = initialEpisode
    private var playbackData: Playback? = null
    private var playSources: PlaySources? = null
    private var exoPlayer: ExoPlayer? = null
    private val picture = PictureControl(root, surfaceView, "vod:${initialItem.id}")
    private val danmuBtn = Theme.pillButton(ctx, "弹幕", icon = TvIcon.DANMU, padH = 12, padV = 8, quiet = true)
    private val danmu = DanmuView(
        ctx,
        scope,
        { exoPlayer },
        ::syncDanmu,
        noticeBand = {
            if (sourceNotice.visibility == View.VISIBLE && sourceNotice.height > 0) {
                sourceNotice.top..sourceNotice.bottom
            } else null
        },
    )
    private val initialSettings = nav.app.userStore.get().settings.also { PlaybackPreferences.observeDefaults(it) }
    private var quality: Quality = PlaybackPreferences.quality ?: initialSettings.quality
    private var actualQuality: Quality? = null
    private var lastPanelAnchor: View? = null
    private var requestedSpeed: Double = PlaybackPreferences.speed ?: initialSettings.speed
    private var speed: Double = requestedSpeed
    private var speedCleanWindows = 0
    private var speedBufferingSample = PlaybackBufferingSample(0L, 0)
    private var resumeAtSec: Double? = restored?.takeIf { it.containsKey("position") }?.getDouble("position")
    private var startedPlayback = false
    private var playingEpisode: Int? = null
    private var loadGeneration = 0L
    private var activeMediaId: String? = null
    private var screenShown = false
    private var playRequested = restored?.getBoolean("play", true) ?: true
    private var sourceStarted = false
    private var progressSample = PlaybackProgressSample(0L, android.os.SystemClock.elapsedRealtime())
    private val bufferSamples = ArrayList<BufferSample>()
    private var bufferScene = "playing"
    private val switchEvents = ArrayList<SwitchEvent>()
    private val failedCandidates = HashSet<String>()
    private var recoveryProgressFromMs: Long? = null
    private var autoAdvanced = false
    private var upNextCancelled = false
    private var preparedNext: Int? = null
    private var overlayVisible = true
    private enum class Panel { EPISODES, LINES, QUALITY, SPEED, DANMU }

    private var panelMode: Panel? = null
    private var lastControl: View? = null
    private var consumedConfirmKey: Int? = null
    private var destroyed = false
    private var lastSavedAt = 0L
    private var userSeeking = false
    private var pendingRemoteSeekMs: Long? = null
    private var speedMeasureJob: Job? = null
    private var speedMeasureGeneration = 0L
    private val speedMeasureProcessedFrames = AtomicInteger()
    private val speedMeasureDropped = AtomicInteger()

    private var loadJob: Job? = null
    private var tickJob: Job? = null
    private var timelineJob: Job? = null
    private var idleJob: Job? = null
    private var osdJob: Job? = null
    private var startupWatchJob: Job? = null
    private var startupBudget = PlaybackStartupBudget()
    private var preloadJob: Job? = null
    private var bufferingJob: Job? = null
    private var seekCommitJob: Job? = null

    override val view: View get() = root

    init {
        danmu.prepare()
        buildLayout()
        buildPlayer()
        loadAndStart(retry = false, fromSource = null)
    }

    override fun onHidden() {
        screenShown = false
        hideSourceNotice()
        pauseStartupWatch()
        resetProgressWatch()
        idleJob?.cancel()
        timelineJob?.cancel()
        showBuffering(false)
        seekCommitJob?.cancel()
        userSeeking = false
        pendingRemoteSeekMs = null
        exoPlayer?.setScrubbingModeEnabled(false)
        saveHistory()
        exoPlayer?.pause()
    }

    override fun onShown() {
        screenShown = true
        resetProgressWatch()
        if (overlayVisible) showOverlay()
        exoPlayer?.let { p ->
            if (p.playbackState == Player.STATE_BUFFERING || (playbackData == null && errorBox.visibility != View.VISIBLE)) showBuffering(true)
            if (playRequested && playbackData != null && !p.isPlaying && errorBox.visibility != View.VISIBLE) {
                p.play()
            }
        }
        watchStartup()
    }

    override fun onDestroy() {
        destroyed = true
        danmu.release()
        hideSourceNotice()
        loadGeneration++
        saveHistory()
        loadJob?.cancel()
        tickJob?.cancel()
        idleJob?.cancel()
        osdJob?.cancel()
        startupWatchJob?.cancel()
        preloadJob?.cancel()
        preparedNext = null
        bufferingJob?.cancel()
        seekCommitJob?.cancel()
        speedMeasureJob?.cancel()
        pendingRemoteSeekMs = null
        exoPlayer?.let { player ->
            val counters = player.videoDecoderCounters
            player.release()
            counters?.let {
                it.ensureUpdated()
                Log.i("PandaTV", "[video-summary] rendered=${it.renderedOutputBufferCount} dropped=${it.droppedBufferCount} skipped=${it.skippedOutputBufferCount}")
            }
        }
        exoPlayer = null
        scope.cancel()
    }

    override fun onBackPressed(): Boolean {
        if (picture.isOpen) { picture.close(); return true }
        if (panelMode != null) {
            closePanel()
            return true
        }
        if (upNextBox.hasFocus()) {
            upNextCancelled = true
            hideUpNext(restoreFocus = true)
            return true
        }
        if (overlayVisible && sourceStarted && errorBox.visibility != View.VISIBLE) {
            setOverlayVisible(false)
            return true
        }
        saveHistory()
        nav.back()
        return true
    }

    override fun dispatchRemoteKey(event: KeyEvent): Boolean {
        if (picture.isOpen) return false
        val mediaKey = when (event.keyCode) {
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE,
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, KeyEvent.KEYCODE_MEDIA_REWIND -> true
            else -> false
        }
        if (event.action != KeyEvent.ACTION_DOWN) {
            if (consumedConfirmKey == event.keyCode) {
                consumedConfirmKey = null
                return true
            }
            return mediaKey
        }
        if (errorBox.visibility == View.VISIBLE) return mediaKey
        if (panelMode != null && !mediaKey) return false

        when (event.keyCode) {
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                if (event.repeatCount == 0) togglePlayPause()
                showOverlay()
                return true
            }
            KeyEvent.KEYCODE_MEDIA_PLAY -> {
                resumePlayback()
                showOverlay()
                return true
            }
            KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                playRequested = false
                exoPlayer?.pause()
                showOverlay()
                return true
            }
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> {
                seekRelative(Constants.SEEK_STEP_SECONDS, focusSeekBar = !overlayVisible, repeat = event.repeatCount)
                return true
            }
            KeyEvent.KEYCODE_MEDIA_REWIND -> {
                seekRelative(-Constants.SEEK_STEP_SECONDS, focusSeekBar = !overlayVisible, repeat = event.repeatCount)
                return true
            }
            KeyEvent.KEYCODE_MENU -> {
                if (event.repeatCount == 0) setOverlayVisible(!overlayVisible)
                return true
            }
        }

        if (!overlayVisible) {
            if (upNextBox.visibility == View.VISIBLE && upNextBox.hasFocus()) {
                if (event.keyCode == KeyEvent.KEYCODE_DPAD_UP || event.keyCode == KeyEvent.KEYCODE_DPAD_DOWN) {
                    showOverlay()
                    return true
                }
                return false
            }
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_LEFT -> {
                    seekRelative(-Constants.SEEK_STEP_SECONDS, focusSeekBar = true, repeat = event.repeatCount)
                    return true
                }
                KeyEvent.KEYCODE_DPAD_RIGHT -> {
                    seekRelative(Constants.SEEK_STEP_SECONDS, focusSeekBar = true, repeat = event.repeatCount)
                    return true
                }
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    consumedConfirmKey = event.keyCode
                    togglePlayPause()
                    showOverlay()
                    return true
                }
                KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN -> {
                    showOverlay()
                    return true
                }
            }
        } else {
            scheduleIdleHide()
        }
        return false
    }

    private fun buildLayout() {
        root.addView(surfaceView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER))
        root.addView(danmu, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            (m.screenH / 4).coerceAtLeast(1),
            Gravity.TOP,
        ))
        root.addView(videoShutter, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.addView(sourceNotice, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = m.safeV + Theme.dp(ctx, 53)
        })
        root.addView(bufferingCard, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.CENTER))

        osdBox.addView(osdIcon)
        osdBox.addView(osdTv)
        root.addView(osdBox, FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
            topMargin = m.safeV + Theme.dp(ctx, 64)
        })

        // Top shade
        topShade.addView(Theme.pillButton(ctx, Copy.Action.BACK, icon = TvIcon.BACK, padH = 12, padV = 8, quiet = true).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                rightMargin = Theme.dp(ctx, 18)
            }
            setOnClickListener {
                saveHistory()
                nav.back()
            }
        })
        val heading = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL }
        heading.addView(titleTv)
        heading.addView(epTv.apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = Theme.dp(ctx, 2)
            }
        })
        topShade.addView(heading, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        clearMarks.setOnClickListener {
            val source = playbackData?.sourceKey ?: return@setOnClickListener
            nav.confirm("清除本线路手动设置的片头片尾标记？", "清除", destructive = true) {
                val prefix = "$itemId:$source:"
                chapterPrefs.edit().remove(prefix + "intro").remove(prefix + "outro").apply()
                if (!destroyed && playbackData?.sourceKey == source) {
                    manualIntro = null
                    manualOutroLength = null
                    clearMarks.visibility = View.GONE
                    showOverlay(danmuBtn)
                    nav.toast("手动标记已清除")
                }
            }
        }
        topShade.addView(clearMarks)
        danmuBtn.setOnClickListener { openPanel(Panel.DANMU, danmuBtn) }
        topShade.addView(danmuBtn)
        syncDanmu()
        topShade.addView(Theme.pillButton(ctx, "画面比例", icon = TvIcon.ASPECT, padH = 12, padV = 8, quiet = true).apply {
            setOnClickListener { button ->
                setOverlayVisible(false)
                danmu.showControls(true)
                picture.open { showOverlay(button) }
            }
        })
        root.addView(topShade, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))

        // Up Next card
        upNextBox.addView(upNextLabelTv)
        upNextBox.addView(upNextTitleTv.apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = Theme.dp(ctx, 4)
                bottomMargin = Theme.dp(ctx, 12)
            }
        })
        val upBtns = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            clipChildren = false
        }
        upNextPlayBtn.apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                rightMargin = Theme.dp(ctx, 10)
            }
            setOnClickListener { advanceToNext() }
        }
        upNextCancelBtn.setOnClickListener {
            upNextCancelled = true
            hideUpNext(restoreFocus = true)
        }
        upBtns.addView(upNextPlayBtn)
        upBtns.addView(upNextCancelBtn)
        upNextBox.addView(upBtns)
        root.addView(upNextBox, FrameLayout.LayoutParams(Theme.dp(ctx, 296), ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM or Gravity.END).apply {
            setMargins(0, 0, m.pageH, Theme.dp(ctx, 134))
        })

        // Bottom controls
        seekBar.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                if (fromUser) {
                    val dur = exoPlayer?.duration ?: 0L
                    if (dur > 0L) updateClock(seekBar.positionAt(progress, dur), dur)
                }
            }
            override fun onStartTrackingTouch(sb: SeekBar?) {
                userSeeking = true
                seekCommitJob?.cancel()
                pendingRemoteSeekMs = null
                exoPlayer?.setScrubbingModeEnabled(true)
            }
            override fun onStopTrackingTouch(sb: SeekBar?) {
                userSeeking = false
                val player = exoPlayer
                val dur = player?.duration ?: 0L
                if (seekBar.isEnabled && player != null && dur > 0L) {
                    val target = seekBar.positionAt(seekBar.progress, dur)
                    seekByViewer(player, target)
                }
                player?.setScrubbingModeEnabled(false)
                refreshTimelineUi()
                scheduleIdleHide()
            }
        })
        seekBar.setOnKeyListener { _, keyCode, event ->
            if (event.action != KeyEvent.ACTION_DOWN) return@setOnKeyListener false
            when (keyCode) {
                KeyEvent.KEYCODE_DPAD_LEFT -> {
                    seekRelative(-Constants.SEEK_STEP_SECONDS, focusSeekBar = false, repeat = event.repeatCount)
                    true
                }
                KeyEvent.KEYCODE_DPAD_RIGHT -> {
                    seekRelative(Constants.SEEK_STEP_SECONDS, focusSeekBar = false, repeat = event.repeatCount)
                    true
                }
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    consumedConfirmKey = keyCode
                    togglePlayPause()
                    scheduleIdleHide()
                    true
                }
                else -> false
            }
        }
        val timelineRow = LinearLayout(ctx).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(seekBar, LinearLayout.LayoutParams(0, Theme.dp(ctx, 36), 1f))
            addView(timeTv, LinearLayout.LayoutParams(Theme.sp(ctx, 139f), ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                leftMargin = Theme.dp(ctx, 10)
            })
        }
        bottomShade.addView(timelineRow, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            bottomMargin = Theme.dp(ctx, 9)
        })

        val barRow = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            clipChildren = false
            clipToPadding = false
        }
        playPauseBtn.setOnClickListener { togglePlayPause(); scheduleIdleHide() }
        nextBtn.setOnClickListener { advanceToNext(fromButton = true) }
        episodesBtn.setOnClickListener { openPanel(Panel.EPISODES, episodesBtn) }
        lineBtn.setOnClickListener { openPanel(Panel.LINES, lineBtn) }
        qualityBtn.setOnClickListener { openPanel(Panel.QUALITY, qualityBtn) }
        speedBtn.setOnClickListener { openPanel(Panel.SPEED, speedBtn) }

        fun addControl(v: View) {
            v.layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                rightMargin = Theme.dp(ctx, 8)
            }
            barRow.addView(v)
        }
        addControl(playPauseBtn)
        addControl(nextBtn)
        barRow.addView(View(ctx), LinearLayout.LayoutParams(0, 1, 1f))
        addControl(episodesBtn)
        addControl(lineBtn)
        addControl(qualityBtn)
        speedBtn.layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        barRow.addView(speedBtn)
        bottomShade.addView(barRow)
        root.addView(bottomShade, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))

        // Side panel
        sidePanel.addView(sideTitleTv)
        sidePanel.addView(panelCaption, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
            topMargin = Theme.dp(ctx, 4)
            bottomMargin = Theme.dp(ctx, 13)
        })
        sidePanel.addView(Theme.hairline(ctx), LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1))
        val sideListClip = FrameLayout(ctx).apply {
            clipChildren = true
            clipToPadding = true
        }
        sideListClip.addView(sideGrid, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        sidePanel.addView(sideListClip, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(errorBox, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.addView(panelScrim, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.addView(sidePanel, FrameLayout.LayoutParams(Theme.dp(ctx, 356), ViewGroup.LayoutParams.MATCH_PARENT, Gravity.END))

        surfaceView.setOnClickListener { if (errorBox.visibility != View.VISIBLE) setOverlayVisible(!overlayVisible) }
        surfaceView.isFocusable = false
    }

    private fun buildPlayer() {
        val maxMemMb = Runtime.getRuntime().maxMemory() / (1024L * 1024L)
        val activityManager = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val memoryInfo = ActivityManager.MemoryInfo().also { activityManager.getMemoryInfo(it) }
        val buffer = PlaybackBufferPolicy.forDevice(
            maxMemoryMb = maxMemMb,
            memoryClassMb = activityManager.memoryClass,
            totalMemoryMb = memoryInfo.totalMem / (1024L * 1024L),
            lowRamDevice = activityManager.isLowRamDevice,
        )
        Log.i("PandaTV", "[buffer] lowRamDevice=${activityManager.isLowRamDevice} memoryClassMb=${activityManager.memoryClass} totalMb=${memoryInfo.totalMem / (1024L * 1024L)} maxHeapMb=$maxMemMb minMs=${buffer.minBufferMs} maxMs=${buffer.maxBufferMs} bytes=${buffer.targetBytes}")
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(buffer.minBufferMs, buffer.maxBufferMs, 1_000, 2_000)
            .setBackBuffer(buffer.backBufferMs, buffer.backBufferMs > 0)
            .setTargetBufferBytes(buffer.targetBytes)
            .setPrioritizeTimeOverSizeThresholds(true)
            .build()
        val renderers = DefaultRenderersFactory(ctx).setEnableDecoderFallback(true)
        val player = ExoPlayer.Builder(ctx, renderers)
            .setLoadControl(loadControl)
            // Align renderer work with CPU wake cycles; this reduces needless wakeups while
            // keeping frame release responsive when playback speed changes.
            .experimentalSetDynamicSchedulingEnabled(true)
            .build()
        player.setVideoSurfaceView(surfaceView)
        player.setPlaybackParameters(player.playbackParameters.withSpeed(speed.toFloat()))
        player.addAnalyticsListener(object : AnalyticsListener {
            override fun onVideoFrameProcessingOffset(eventTime: AnalyticsListener.EventTime, totalProcessingOffsetUs: Long, frameCount: Int) {
                if (requestedSpeed > 1.0 && player.isPlaying) speedMeasureProcessedFrames.addAndGet(frameCount)
            }

            override fun onDroppedVideoFrames(eventTime: AnalyticsListener.EventTime, count: Int, elapsedMs: Long) {
                if (requestedSpeed > 1.0 && player.isPlaying) speedMeasureDropped.addAndGet(count)
            }
        })
        player.addListener(object : Player.Listener {
            private fun isCurrentMedia(): Boolean = !destroyed && playbackData != null &&
                activeMediaId != null && player.currentMediaItem?.mediaId == activeMediaId

            override fun onEvents(player: Player, events: Player.Events) {
                if (!isCurrentMedia()) return
                if (events.containsAny(
                        Player.EVENT_TIMELINE_CHANGED, Player.EVENT_PLAYBACK_STATE_CHANGED,
                        Player.EVENT_IS_PLAYING_CHANGED, Player.EVENT_POSITION_DISCONTINUITY,
                        Player.EVENT_AVAILABLE_COMMANDS_CHANGED,
                    )) refreshTimelineUi()
            }

            override fun onVideoSizeChanged(videoSize: VideoSize) {
                if (!isCurrentMedia()) return
                picture.update(videoSize)
            }

            override fun onPositionDiscontinuity(
                oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo,
                reason: Int,
            ) {
                if (!isCurrentMedia()) return
                if (sourceStarted && !userSeeking) danmu.updatePosition(newPosition.positionMs, forceSync = true)
                danmu.invalidate()
                progressSample = PlaybackProgressSample(
                    newPosition.positionMs.coerceAtLeast(0L),
                    android.os.SystemClock.elapsedRealtime(),
                )
                if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                    bufferScene = "seek"
                    bufferSamples.clear()
                }
                recoveryProgressFromMs = null
            }

            override fun onRenderedFirstFrame() {
                if (!isCurrentMedia()) return
                if (!sourceStarted) playbackData?.lineKey?.let { line ->
                    nav.app.playback.confirmPlayback(itemId, episode, line, mediaItem?.episodeKey(episode))
                }
                videoShutter.visibility = View.GONE
                sourceStarted = true
                startedPlayback = true
                loadDanmu()
                startupWatchJob?.cancel()
                startupBudget.finish()
                syncButtons()
                if (player.isPlaying) showSourceNotice()
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (!isCurrentMedia()) return
                when (playbackState) {
                    Player.STATE_BUFFERING -> {
                        val bufferingDecision = if (
                            sourceStarted && playRequested && player.playWhenReady && !userSeeking &&
                                pendingRemoteSeekMs == null && bufferScene != "seek"
                        ) {
                            PlaybackSpeedPolicy.observeBuffering(
                                speed,
                                requestedSpeed,
                                speedBufferingSample,
                                android.os.SystemClock.elapsedRealtime(),
                            )
                        } else null
                        if (bufferingDecision != null) {
                            speedBufferingSample = bufferingDecision.sample
                            if (bufferingDecision.changed) {
                                val previousSpeed = speed
                                speed = bufferingDecision.speed
                                player.setPlaybackParameters(player.playbackParameters.withSpeed(speed.toFloat()))
                                speedCleanWindows = 0
                                Log.i("PandaTV", "[speed] requested=${requestedSpeed}x reason=buffering from=${previousSpeed}x rate=${speed}x windowMs=${PlaybackSpeedPolicy.BUFFERING_WINDOW_MS}")
                                syncButtons()
                                showOsd(TvIcon.SPEED, "${Rules.speedLabel(previousSpeed)} → ${Rules.speedLabel(speed)}")
                            }
                        }
                        resetSpeedWindow()
                        showBuffering(true)
                    }
                    Player.STATE_READY -> {
                        showBuffering(false)
                        bufferScene = "playing"
                        syncButtons()
                        scheduleIdleHide()
                    }
                    Player.STATE_ENDED -> {
                        hideSourceNotice()
                        showBuffering(false)
                        val s = nav.app.userStore.get().settings
                        if (hasNextEpisode() && s.autoNext && !upNextCancelled) {
                            advanceToNext()
                        } else {
                            saveHistory()
                            showOverlay()
                        }
                    }
                    else -> {}
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (!isCurrentMedia()) return
                if (sourceStarted) danmu.onPlaybackState(isPlaying, player.currentPosition.coerceAtLeast(0L))
                else danmu.invalidate()
                resetProgressWatch()
                if (isPlaying) {
                    sourceNotice.resume()
                    if (sourceStarted) showSourceNotice()
                } else {
                    sourceNotice.pause()
                }
                if (isPlaying && requestedSpeed > 1.0) measureSpeedPlayback()
                else if (!isPlaying) resetSpeedWindow()
                syncButtons()
                if (!isPlaying && startedPlayback && !userSeeking && !player.playWhenReady) saveHistory()
            }

            override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                if (!isCurrentMedia()) return
                if (playWhenReady) watchStartup() else pauseStartupWatch()
                syncButtons()
            }

            override fun onTracksChanged(tracks: Tracks) {
                if (!isCurrentMedia()) return
                for (group in tracks.groups) {
                    if (group.type == C.TRACK_TYPE_VIDEO && group.isSelected) {
                        for (i in 0 until group.length) {
                            if (group.isTrackSelected(i)) {
                                val fmt = group.getTrackFormat(i)
                                Quality.forPicture(fmt.width, fmt.height)?.let { q ->
                                    if (actualQuality != q) {
                                        actualQuality = q
                                        syncButtons()
                                    }
                                }
                                break
                            }
                        }
                    }
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                if (isCurrentMedia()) handlePlaybackFailure(error)
            }
        })
        exoPlayer = player
        startTickLoop()
    }

    private fun loadAndStart(
        retry: Boolean,
        fromSource: String?,
        retryFailureKind: FailureKind? = null,
        userRetry: Boolean = false,
        retainCurrent: Boolean = false,
        rejectedCandidates: Set<String> = emptySet(),
        automatic: Boolean = false,
    ) {
        preparedNext = null
        seekCommitJob?.cancel()
        userSeeking = false
        pendingRemoteSeekMs = null
        exoPlayer?.setScrubbingModeEnabled(false)
        saveHistory()
        val generation = ++loadGeneration
        val targetEpisode = episode
        val switchingFrom = playbackData?.takeIf { playingEpisode == targetEpisode }
        val targetQuality = quality
        val targetResume = resumeAtSec
        speedBufferingSample = PlaybackBufferingSample(0L, 0)
        bufferScene = "playing"
        bufferSamples.clear()
        val keepPicture = playbackData != null && playingEpisode == targetEpisode && videoShutter.visibility == View.GONE
        val keepPlaying = keepPicture && sourceStarted && (!retry || retainCurrent)
        resumeAtSec = null
        loadJob?.cancel()
        startupWatchJob?.cancel()
        preloadJob?.cancel()
        idleJob?.cancel()
        if (!keepPicture) {
            // A different episode must never show or save the old episode's media.
            danmu.clear()
            hideSourceNotice()
            activeMediaId = null
            startedPlayback = false
            playingEpisode = null
            sourceStarted = false
            playbackData = null
            clearMarks.visibility = View.GONE
            playSources = null
            actualQuality = null
            picture.update(null)
            videoShutter.visibility = View.VISIBLE
            exoPlayer?.apply {
                pause()
                stop()
                clearMediaItems()
            }
            userSeeking = false
            syncTimeline()
            hideUpNext(restoreFocus = false)
            osdJob?.cancel()
            osdBox.visibility = View.GONE
            preparedNext = null
            autoAdvanced = false
            upNextCancelled = false
        }
        errorBox.visibility = View.GONE
        if (!retry || userRetry) showOverlay()
        if (!keepPlaying) {
            sourceStarted = false
            showBuffering(true)
        }
        mediaItem?.let { updateHeader(it) }
        syncButtons()

        loadJob = scope.launch {
            try {
                val item = mediaItem ?: return@launch
                val dataSource = nav.app.douban
                val playbackService = nav.app.playback
                val (resolved, hints) = awaitScreenRequest(scope, timeoutMs = 40_000L) {
                    val workHints = dataSource.workHints(item.id)
                    var candidate: Playback? = null
                    var lastError: Throwable? = null
                    val maxTries = if (retry || fromSource != null || automatic) 1 else 3
                    for (attempt in 0 until maxTries) {
                        try {
                            candidate = playbackService.resolve(item, targetEpisode, targetQuality, retry = retry,
                                hints = workHints, from = fromSource, retryFailureKind = retryFailureKind, switchingFrom = switchingFrom,
                                userRetry = userRetry, failedCandidates = rejectedCandidates, automatic = automatic)
                            break
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (error: Throwable) {
                            lastError = error
                            val message = error.message.orEmpty()
                            val finalAnswer = message in listOf(
                                Copy.Extra.SOURCE_UNAVAILABLE, Copy.Extra.NO_ENABLED_ROUTES, Copy.Extra.PLUGIN_APPROVAL_REQUIRED,
                                Copy.Extra.DRPY_ACCESS_DENIED, Copy.Extra.DRPY_MISSING_DETAIL,
                                Copy.Extra.NO_EPISODE, Copy.Extra.NOT_FOUND, Copy.Extra.INVALID_INPUT,
                                Copy.Extra.UNSUPPORTED_PLAYBACK, Copy.Extra.LINES_EXHAUSTED,
                            )
                            if (finalAnswer || attempt == maxTries - 1) break
                            delay(800L)
                        }
                    }
                    (candidate ?: throw (lastError ?: IllegalStateException(Copy.Extra.PLAYER_RETRY))) to workHints
                }
                coroutineContext.ensureActive()
                if (destroyed || generation != loadGeneration) return@launch
                // During catalogue lookup the viewer can keep watching, pause or seek.
                if (retainCurrent && keepPlaying && resolved.sourceKey == switchingFrom?.sourceKey && exoPlayer?.playerError == null) return@launch
                val position = if (keepPlaying) exoPlayer?.currentPosition?.div(1000.0) ?: targetResume else targetResume
                saveHistory()
                sourceStarted = false
                startedPlayback = false
                recoveryProgressFromMs = null
                playbackData = resolved
                // Honor per-source marks saved by earlier versions of the player.
                val prefix = "$itemId:${resolved.sourceKey}:"
                manualIntro = chapterPrefs.getFloat(prefix + "intro", 0f).takeIf { it > 0 }?.toDouble()
                manualOutroLength = chapterPrefs.getFloat(prefix + "outro", 0f).takeIf { it > 0 }?.toDouble()
                clearMarks.visibility = if (manualIntro != null || manualOutroLength != null) View.VISIBLE else View.GONE
                openingSeek.clear()
                observedOpening = false
                learnedChapters = ChapterMarks()
                learnedDurationMs = 0L
                introSkipped = false
                outroSkipped = false
                startExoPlayer(item, resolved, targetEpisode, position, generation)
                if (resolved.format == "mp4" && resolved.intro == null && resolved.outro == null) launch {
                    val marks = runCatching { playbackService.mp4Chapters(resolved.url) }.getOrNull()
                    coroutineContext.ensureActive()
                    if (!destroyed && generation == loadGeneration && marks != null) {
                        playbackData = resolved.copy(intro = marks.intro, outro = marks.outro)
                    }
                }

                launch {
                    for (complete in listOf(false, true)) {
                        val srcs = runCatching { playbackService.sources(item, targetEpisode, hints, complete) }.getOrNull()
                        val available = if (complete) runCatching { playbackService.availability(item, hints, true) }.getOrNull() else null
                        coroutineContext.ensureActive()
                        if (destroyed || generation != loadGeneration) return@launch
                        val oldItem = mediaItem
                        val panel = panelMode
                        val focusedEpisode = if (panel == Panel.EPISODES && oldItem != null) Rules.playableEpisodes(oldItem).getOrNull(sideGrid.selectedPosition) else null
                        if (srcs != null) updateSources(srcs)
                        if (available != null) {
                            val key = item.episodeKey(targetEpisode)
                            val refreshed = available.applyTo(item)
                            val hasCurrent = if (key == null) refreshed.episodeKeys == null else refreshed.episodeKeys?.contains(key) == true
                            if (hasCurrent) {
                                episode = Rules.episodeToPlay(refreshed, targetEpisode, key)
                                playingEpisode = episode
                                mediaItem = refreshed
                                updateHeader(refreshed)
                            }
                        }
                        syncButtons()
                        if (panel == Panel.EPISODES && oldItem != mediaItem) {
                            openPanel(panel, episodesBtn)
                            val position = mediaItem?.let { Rules.playableEpisodes(it).indexOf(focusedEpisode) } ?: -1
                            if (position >= 0) sideGrid.selectedPosition = position
                        }
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (t: Throwable) {
                if (destroyed || generation != loadGeneration) return@launch
                if (keepPlaying && sourceStarted && exoPlayer?.playerError == null) {
                    if (!retainCurrent) showOsd(TvIcon.REFRESH, Copy.Extra.LINE_SWITCH_FAILED)
                    scheduleIdleHide()
                } else {
                    val item = mediaItem ?: return@launch
                    if (playSources == null && nav.app.playback.hasManualSelection(item.id)) {
                        playSources = PlaySources(emptyList(), manual = true)
                    }
                    val changeLine = showError(t)
                    val hints = nav.app.douban.workHints(item.id)
                    for (complete in listOf(false, true)) {
                        val sources = runCatching { nav.app.playback.sources(item, targetEpisode, hints, complete) }.getOrNull()
                        coroutineContext.ensureActive()
                        if (destroyed || generation != loadGeneration) return@launch
                        if (sources == null) continue
                        updateSources(sources)
                        changeLine.visibility = View.VISIBLE
                    }
                }
            }
        }
    }

    private fun startExoPlayer(item: MediaItem, pb: Playback, targetEpisode: Int, targetResume: Double?, generation: Long) {
        val player = exoPlayer ?: return
        actualQuality = pb.quality
        val h = nav.app.userStore.get().history.firstOrNull { it.id == item.id }
        val startSec = targetResume ?: Rules.resumePosition(h, targetEpisode, item.episodeKey(targetEpisode)).takeIf { it > 0.0 }
            ?: Rules.startPosition(pb, nav.app.userStore.get().settings)

        val mediaId = "$itemId:$targetEpisode:$generation"
        val m3Item = Media3Item.Builder().setUri(pb.url).setMediaId(mediaId).build()
        val source = if (!pb.publicMedia && (pb.headers.isNotEmpty() || pb.sourceKey?.startsWith("tvbox:") == true)) {
            val ua = pb.headers.entries.firstOrNull { it.key.equals("user-agent", ignoreCase = true) }?.value
                ?: "Mozilla/5.0 (Linux; Android 11) PandaTV/1.0"
            val extraHeaders = pb.headers.filterKeys { !it.equals("user-agent", ignoreCase = true) }
            val httpFactory = DefaultHttpDataSource.Factory()
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(15_000)
                .setReadTimeoutMs(25_000)
                .setUserAgent(ua)
                .setDefaultRequestProperties(extraHeaders)
            if (pb.format == "hls") HlsMediaSource.Factory(httpFactory).createMediaSource(m3Item)
            else DefaultMediaSourceFactory(httpFactory).createMediaSource(m3Item)
        } else {
            val scope = pb.sourceKey?.takeIf { pb.publicMedia }?.let { PublicMediaScope(it, pb.headers, pb.mediaHeaderAddress ?: pb.url) }
            val dsFactory = PandaMediaDataSource.Factory(nav.app.warmCache, scope, progressive = pb.format != "hls")
            if (pb.format == "hls") {
                HlsMediaSource.Factory(dsFactory).createMediaSource(m3Item)
            } else {
                ProgressiveMediaSource.Factory(dsFactory).createMediaSource(m3Item)
            }
        }
        playingEpisode = targetEpisode
        if (!pb.builtIn) hideSourceNotice()
        activeMediaId = mediaId
        startupBudget = PlaybackStartupBudget()
        player.setMediaSource(source, (startSec * 1000.0).toLong().coerceAtLeast(0L))
        player.prepare()
        player.playWhenReady = screenShown && playRequested
        progressSample = PlaybackProgressSample(0L, android.os.SystemClock.elapsedRealtime())
        syncButtons()

        watchStartup()
    }

    private fun pauseStartupWatch() {
        startupWatchJob?.cancel()
        startupWatchJob = null
        startupBudget.pause(android.os.SystemClock.elapsedRealtime())
    }

    private fun showSourceNotice() {
        val currentEpisode = playingEpisode ?: return
        if (!screenShown || playbackData?.builtIn != true || notifiedEpisode == currentEpisode) return
        notifiedEpisode = currentEpisode
        sourceNotice.start()
    }

    private fun hideSourceNotice() = sourceNotice.stop()

    private fun watchStartup() {
        pauseStartupWatch()
        val player = exoPlayer ?: return
        if (destroyed || !screenShown || !playRequested || !player.playWhenReady || sourceStarted ||
            playbackData == null || errorBox.visibility == View.VISIBLE) return
        val generation = loadGeneration
        val remaining = startupBudget.resume(android.os.SystemClock.elapsedRealtime())
        startupWatchJob = scope.launch {
            delay(remaining)
            if (!destroyed && generation == loadGeneration && screenShown && playRequested &&
                player.playWhenReady && !sourceStarted && errorBox.visibility != View.VISIBLE) {
                handlePlaybackFailure(IllegalStateException("startup timeout"))
            }
        }
    }

    private fun resetProgressWatch() {
        bufferSamples.clear()
        progressSample = PlaybackProgressSample(exoPlayer?.currentPosition?.coerceAtLeast(0L) ?: 0L, android.os.SystemClock.elapsedRealtime())
        recoveryProgressFromMs = null
    }

    private fun handlePlaybackFailure(
        cause: Throwable,
        retainCurrent: Boolean = false,
    ): Boolean {
        if (destroyed) return false
        val failed = playbackData
        val reconnect = !retainCurrent && (sourceStarted || failed?.drpy == true) && failed?.candidateId !in failedCandidates
        if (retainCurrent) {
            if (failed?.drpy == true || playSources?.manual == true || loadJob?.isActive == true || failedCandidates.isNotEmpty()) return false
            val now = System.currentTimeMillis()
            val budget = nav.app.ruleCalibration?.budget
            val allowed = budget?.let { SwitchBudgetRules.evaluateSwitch(switchEvents, now, it).allowed } ?: (switchEvents.size < 2)
            if (!allowed) return false
            switchEvents.add(SwitchEvent(now, "auto"))
        } else {
            if (activeMediaId == null) return false
            hideSourceNotice()
            playbackData?.candidateId?.let(failedCandidates::add)
            activeMediaId = null
        }
        userSeeking = false
        pendingRemoteSeekMs = null
        exoPlayer?.setScrubbingModeEnabled(false)
        saveHistory()
        val p = exoPlayer
        if (p != null && p.duration > 0L) resumeAtSec = p.currentPosition.coerceAtLeast(0L) / 1000.0
        if (!retainCurrent) p?.pause()
        Log.i("PandaTV", "[recovery] episode=$episode source=${playbackData?.sourceKey} reason=${cause.message?.take(100)} preventive=$retainCurrent")
        loadAndStart(
            retry = true,
            fromSource = null,
            retryFailureKind = if (retainCurrent) null else playbackFailureKind(sourceStarted),
            retainCurrent = retainCurrent,
            rejectedCandidates = when {
                retainCurrent -> emptySet()
                reconnect -> failedCandidates.filterNot { it == failed?.candidateId }.toSet()
                else -> failedCandidates.toSet()
            },
        )
        return true
    }

    private fun updateSources(sources: PlaySources) {
        val previous = playSources
        if (previous == sources) return
        playSources = sources
        if (panelMode != Panel.LINES) return
        // The first row is always automatic. Late sites can reorder the other rows.
        val index = sideGrid.selectedPosition
        val focused = previous?.list?.getOrNull(index - 1)?.key
        openPanel(Panel.LINES, lastPanelAnchor ?: lineBtn)
        val position = sources.list.indexOfFirst { it.key == focused }
        if (index == 0 || position >= 0) sideGrid.selectedPosition = position + 1
    }

    private fun showError(t: Throwable): View {
        picture.close()
        danmu.clear()
        hideSourceNotice()
        startedPlayback = false
        sourceStarted = false
        activeMediaId = null
        videoShutter.visibility = View.VISIBLE
        exoPlayer?.pause()
        exoPlayer?.stop()
        exoPlayer?.clearMediaItems()
        showBuffering(false)
        closePanel(restoreFocus = false)
        hideUpNext(restoreFocus = false)
        osdBox.visibility = View.GONE
        topShade.visibility = View.GONE
        bottomShade.visibility = View.GONE
        timelineJob?.cancel()
        topShade.descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
        bottomShade.descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
        errorBox.removeAllViews()
        val msg = if (playSources?.manual == true) Copy.Extra.MANUAL_LINE_FAILED else Copy.errorText(t)
        val box = Theme.emptyOrErrorBox(ctx, msg, Copy.Action.RETRY, focusRetry = true) {
            failedCandidates.clear()
            switchEvents.clear()
            loadAndStart(retry = true, fromSource = null, userRetry = true)
        }
        val changeLine = Theme.pillButton(ctx, Copy.Extra.LINE, icon = TvIcon.LINE).apply {
            visibility = if (playSources != null) View.VISIBLE else View.GONE
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                topMargin = Theme.dp(ctx, 12)
            }
            setOnClickListener { openPanel(Panel.LINES, this) }
        }
        box.addView(changeLine)
        box.addView(Theme.pillButton(ctx, Copy.Action.BACK, icon = TvIcon.BACK).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                topMargin = Theme.dp(ctx, 12)
            }
            setOnClickListener { nav.back() }
        })
        errorBox.addView(box)
        errorBox.visibility = View.VISIBLE
        return changeLine
    }

    private fun showBuffering(visible: Boolean) {
        bufferingJob?.cancel()
        if (!visible) {
            bufferingCard.visibility = View.GONE
            return
        }
        bufferingJob = scope.launch {
            val resuming = videoShutter.visibility == View.GONE && failedCandidates.isNotEmpty()
            if (resuming) delay(1_000) else if (sourceStarted) delay(250)
            if (!destroyed && screenShown && errorBox.visibility != View.VISIBLE) {
                bufferingText.text = if (sourceStarted || resuming) Copy.Player.BUFFERING else Copy.Player.PREPARING
                bufferingCard.visibility = View.VISIBLE
            }
        }
    }

    private fun hideUpNext(restoreFocus: Boolean) {
        if (upNextBox.visibility != View.VISIBLE) return
        val hadFocus = upNextBox.hasFocus()
        upNextBox.visibility = View.GONE
        if (hadFocus && restoreFocus) showOverlay(lastControl?.takeIf { it.visibility == View.VISIBLE } ?: playPauseBtn)
    }

    private fun updateClock(positionMs: Long, durationMs: Long) {
        val total = if (durationMs > 0L) Rules.clock(durationMs / 1000.0) else "--:--"
        val clock = "${Rules.clock(positionMs / 1000.0)} / $total"
        if (timeTv.text != clock) timeTv.text = clock
    }

    private fun syncTimeline() {
        val active = exoPlayer?.takeIf { activeMediaId != null && it.currentMediaItem?.mediaId == activeMediaId }
        val duration = (active?.duration ?: 0L).coerceAtLeast(0L)
        val available = duration > 0L && active?.isCurrentMediaItemSeekable == true
        seekBar.setAvailable(available)
        if (userSeeking && available) return
        val actual = (active?.currentPosition ?: 0L).coerceAtLeast(0L)
        val position = if (duration > 0L) (pendingRemoteSeekMs ?: actual).coerceIn(0L, duration) else actual
        seekBar.showPosition(position, active?.bufferedPosition ?: 0L, duration)
        updateClock(position, duration)
    }

    private fun timelineVisible(): Boolean = screenShown && overlayVisible && bottomShade.isShown && panelMode == null

    private fun refreshTimelineUi() {
        if (!timelineVisible()) {
            timelineJob?.cancel()
            return
        }
        syncTimeline()
        val player = exoPlayer
        if (player?.isPlaying != true && player?.playbackState != Player.STATE_BUFFERING) {
            timelineJob?.cancel()
            return
        }
        if (timelineJob?.isActive == true) return
        val interval = if (TvMotion.isConstrained(ctx)) 500L else 250L
        timelineJob = scope.launch {
            while (timelineVisible()) {
                delay(interval)
                if (timelineVisible()) syncTimeline()
            }
        }
    }

    private fun startTickLoop() {
        tickJob?.cancel()
        tickJob = scope.launch {
            while (!destroyed) {
                delay(1000L)
                val p = exoPlayer ?: continue
                if (errorBox.visibility == View.VISIBLE || playbackData == null) continue
                val durMs = p.duration.takeIf { it > 0L } ?: 0L
                val posMs = p.currentPosition.coerceAtLeast(0L)
                if (screenShown && sourceStarted && !userSeeking && pendingRemoteSeekMs == null) danmu.updatePosition(posMs)
                val nowMs = android.os.SystemClock.elapsedRealtime()
                val monitoring = screenShown && sourceStarted && playRequested && p.playWhenReady && !userSeeking && pendingRemoteSeekMs == null &&
                    p.playbackState != Player.STATE_IDLE && p.playbackState != Player.STATE_ENDED
                val previousPosition = progressSample.positionMs
                progressSample = PlaybackProgressPolicy.observe(posMs, nowMs, progressSample, monitoring)
                val config = nav.app.ruleCalibration?.buffer
                if (failedCandidates.isNotEmpty() && monitoring && p.isPlaying && progressSample.positionMs > previousPosition) {
                    val from = recoveryProgressFromMs ?: posMs.also { recoveryProgressFromMs = it }
                    if (posMs - from >= (config?.playingRiseWindowSec ?: 5.0) * 1000.0) failedCandidates.clear()
                } else recoveryProgressFromMs = null
                if (monitoring) {
                    val bufferedAhead = (p.bufferedPosition - posMs).coerceAtLeast(0L) / 1000.0
                    val bufferedToEnd = durMs > 0L && p.bufferedPosition >= durMs - 50L
                    bufferSamples.add(BufferSample(nowMs, bufferedAhead, posMs / 1000.0, bufferedToEnd))
                    bufferSamples.removeAll { nowMs - it.at > 30_000L }
                    val verdict = config?.let { BufferRules.shouldTakeOver(bufferScene, bufferSamples, it) }
                    if (bufferScene == "seek") bufferScene = "playing"
                    if (config != null && verdict?.takeOver == true && PlaybackProgressPolicy.needsBufferRecovery(
                            verdict.reason, p.playbackState == Player.STATE_BUFFERING, (playSources?.list?.size ?: 0) > 1,
                            nowMs - progressSample.advancedAtMs, config.playingRiseWindowSec)) {
                        val recovering = handlePlaybackFailure(IllegalStateException("${verdict.reason} buffer takeover"),
                            retainCurrent = verdict.reason == "low-buffer")
                        if (recovering) {
                            progressSample = PlaybackProgressSample(posMs, nowMs)
                            continue
                        }
                    }
                }
                if (monitoring && sourceStarted) {
                    val sourceKey = playbackData?.sourceKey
                    val stalling = p.playbackState == Player.STATE_BUFFERING || (p.isPlaying && posMs <= previousPosition)
                    if (sourceKey != null) nav.app.sourceHealth?.updateLive(
                        sourceKey,
                        playSeconds = if (p.isPlaying && !stalling) 1.0 else 0.0,
                        stallSeconds = if (stalling) 1.0 else 0.0,
                    )
                }
                if (monitoring && PlaybackProgressPolicy.isStalled(nowMs, progressSample)) {
                    progressSample = PlaybackProgressSample(posMs, nowMs)
                    handlePlaybackFailure(IllegalStateException("stall timeout"))
                    continue
                }

                if (durMs > 0L && !userSeeking) {
                    val posSec = posMs / 1000.0
                    val durSec = durMs / 1000.0

                    val settings = nav.app.userStore.get().settings
                    val following = nextEpisode()
                    val enoughAhead = p.bufferedPosition >= durMs - 50L || p.bufferedPosition - posMs >= 10_000L * speed
                    if (following != null && preparedNext != following && durSec - posSec <= 90.0 &&
                        monitoring && p.isPlaying && enoughAhead) {
                        preparedNext = following
                        preloadJob?.cancel()
                        mediaItem?.let { item ->
                            val targetEpisode = following
                            val targetQuality = quality
                            preloadJob = scope.launch(Dispatchers.IO) {
                                runCatching {
                                    nav.app.playback.resolve(item, targetEpisode, targetQuality, hints = nav.app.douban.workHints(item.id))
                                }
                            }
                        }
                    }
                    if (monitoring && p.isPlaying && System.currentTimeMillis() - lastSavedAt >= Constants.HISTORY_SAVE_SECONDS * 1000L) {
                        saveHistory()
                    }
                    val source = playbackData ?: continue
                    val series = source.chapterSeriesKey
                    val currentEpisode = playingEpisode
                    val explicit = ChapterMarks(source.intro, source.outro).withManual(manualIntro, manualOutroLength, durSec)
                    if (settings.skipIntro && series != null && currentEpisode != null && learnedDurationMs != durMs) {
                        learnedChapters = chapterHistory.marks(series, currentEpisode, durSec)
                        learnedDurationMs = durMs
                    }
                    val opening = explicit.intro ?: learnedChapters.intro?.takeIf { it.end <= (explicit.outro ?: durSec) }
                    val closing = explicit.outro ?: learnedChapters.outro?.takeIf { following != null && it >= (opening?.end ?: 0.0) }
                    val end = if (settings.skipIntro) closing ?: durSec else durSec
                    if (monitoring && p.isPlaying && p.isCurrentMediaItemSeekable && settings.skipIntro) {
                        if (series != null && currentEpisode != null && explicit.intro == null) {
                            openingSeek.confirm(posSec)?.let {
                                chapterHistory.recordOpening(series, currentEpisode, durSec, it)
                                observedOpening = true
                            }
                        }
                        val previousSec = previousPosition / 1000.0
                        // Inferred marks only trigger during natural playback across the boundary.
                        if (!introSkipped && opening != null && posSec >= opening.start && posSec < opening.end &&
                            (explicit.intro != null || (previousSec <= opening.start && posSec - opening.start <= 3.0))) {
                            introSkipped = true
                            openingSeek.clear()
                            p.seekTo((opening.end * 1000).toLong())
                            showOsd(TvIcon.FORWARD, "已跳过片头")
                            continue
                        }
                        if (!outroSkipped && closing != null && posSec >= end && posSec < durSec &&
                            (explicit.outro != null || (previousSec < end && posSec - end <= 3.0 && !upNextCancelled))) {
                            outroSkipped = true
                            openingSeek.clear()
                            if (following != null && settings.autoNext && !upNextCancelled) {
                                advanceToNext()
                            } else {
                                p.seekTo(durMs)
                                showOsd(TvIcon.FORWARD, "已跳过片尾")
                            }
                            continue
                        }
                    }
                    val up = Rules.upNextSeconds(posSec, end, hasNextEpisode(), settings.autoNext, upNextCancelled)
                    if (up != null && panelMode == null && !picture.isOpen) {
                        val wasGone = upNextBox.visibility != View.VISIBLE
                        upNextBox.visibility = View.VISIBLE
                        upNextLabelTv.text = Copy.fmt(Copy.Player.UP_NEXT, "n" to up)
                        upNextTitleTv.text = if (following == null) "" else mediaItem?.let { Rules.episodeHeading(it, following) }.orEmpty()
                        if (wasGone && !overlayVisible) {
                            upNextPlayBtn.post { if (!destroyed && !overlayVisible && panelMode == null && upNextPlayBtn.isShown) upNextPlayBtn.requestFocus() }
                        }
                    } else {
                        hideUpNext(restoreFocus = true)
                    }
                }
            }
        }
    }

    private fun updateHeader(item: MediaItem) {
        titleTv.text = item.title
        val heading = Rules.episodeHeading(item, episode)
        epTv.visibility = if (heading != null) View.VISIBLE else View.GONE
        epTv.text = heading ?: ""
        nextBtn.visibility = if (hasNextEpisode()) View.VISIBLE else View.GONE
        episodesBtn.visibility = if ((item.episodeNumbers?.size ?: item.episodes ?: 0) > 1) View.VISIBLE else View.GONE
    }

    private fun syncButtons() {
        val playing = playRequested && screenShown && exoPlayer?.playbackState != Player.STATE_ENDED
        (playPauseBtn.getChildAt(0) as? TvIconView)?.setIcon(if (playing) TvIcon.PAUSE else TvIcon.PLAY)
        (playPauseBtn.getChildAt(1) as? TextView)?.text = if (playing) Copy.Player.PAUSE else Copy.Player.PLAY
        (speedBtn.getChildAt(1) as? TextView)?.text = if (speed == 1.0) Copy.Player.SPEED else Rules.speedLabel(speed)

        val pb = playbackData
        if (pb?.qualities.orEmpty().size > 1) {
            qualityBtn.visibility = View.VISIBLE
            (qualityBtn.getChildAt(1) as? TextView)?.text = (actualQuality ?: pb?.quality ?: quality).label
        } else {
            qualityBtn.visibility = View.GONE
        }

        val srcs = playSources
        lineBtn.visibility = if (srcs != null && srcs.list.isNotEmpty()) View.VISIBLE else View.GONE
        val curName = srcs?.list?.firstOrNull { it.key == srcs.current }?.name
        (lineBtn.getChildAt(1) as? TextView)?.text = if (curName != null) "${Copy.Extra.LINE}: $curName" else Copy.Extra.LINE
    }

    private fun togglePlayPause() {
        val p = exoPlayer ?: return
        if (playRequested && p.playbackState != Player.STATE_ENDED) {
            playRequested = false
            pauseStartupWatch()
            resetProgressWatch()
            p.pause()
            showOsd(TvIcon.PAUSE, Copy.Player.PAUSE)
        } else {
            resumePlayback()
            showOsd(TvIcon.PLAY, Copy.Player.PLAY)
        }
    }

    private fun resumePlayback() {
        val player = exoPlayer ?: return
        if (player.playbackState == Player.STATE_ENDED) {
            upNextCancelled = false
            introSkipped = false
            outroSkipped = false
            player.seekTo(0L)
        }
        playRequested = true
        resetProgressWatch()
        player.play()
        watchStartup()
    }

    private fun seekRelative(deltaSec: Int, focusSeekBar: Boolean, repeat: Int = 0) {
        val p = exoPlayer ?: return
        val dur = p.duration
        if (activeMediaId == null || p.currentMediaItem?.mediaId != activeMediaId || dur <= 0L || !p.isCurrentMediaItemSeekable) {
            showOverlay()
            return
        }
        val multiplier = when {
            repeat >= 12 -> 3
            repeat >= 5 -> 2
            else -> 1
        }
        val target = RemoteSeekTarget.relative(p.currentPosition, pendingRemoteSeekMs, deltaSec * multiplier * 1000L, dur) ?: return
        pendingRemoteSeekMs = target
        seekCommitJob?.cancel()
        seekCommitJob = scope.launch {
            delay(110L)
            if (!screenShown || destroyed || exoPlayer !== p) return@launch
            // A key burst commits just one seek. Media3 scrubbing mode suppresses
            // playback and is only needed while the user is dragging the thumb.
            seekByViewer(p, target)
            pendingRemoteSeekMs = null
            refreshTimelineUi()
        }
        showOsd(
            if (deltaSec >= 0) TvIcon.FORWARD else TvIcon.REWIND,
            Copy.fmt(Copy.Player.SEEK_TO, "time" to Rules.clock(target / 1000.0)),
        )
        showOverlay(focusTarget = if (focusSeekBar) seekBar else null)
    }

    private fun seekByViewer(player: ExoPlayer, target: Long) {
        val source = playbackData
        if (sourceStarted && source?.chapterSeriesKey != null && source.intro == null && manualIntro == null &&
            !observedOpening && nav.app.userStore.get().settings.skipIntro) {
            openingSeek.seek(player.currentPosition / 1000.0, target / 1000.0)
        }
        player.seekTo(target)
    }

    private fun changeSpeed(next: Double) {
        if (requestedSpeed == next) return
        requestedSpeed = next
        speed = requestedSpeed
        speedCleanWindows = 0
        speedBufferingSample = PlaybackBufferingSample(0L, 0)
        PlaybackPreferences.speed = requestedSpeed
        exoPlayer?.let { it.setPlaybackParameters(it.playbackParameters.withSpeed(speed.toFloat())) }
        measureSpeedPlayback()
        syncButtons()
        showOsd(TvIcon.SPEED, Rules.speedLabel(speed))
        scheduleIdleHide()
    }

    private fun resetSpeedWindow() {
        speedMeasureJob?.cancel()
        speedMeasureGeneration++
        speedCleanWindows = 0
        speedMeasureProcessedFrames.set(0)
        speedMeasureDropped.set(0)
    }

    /** Use public Media3 analytics callbacks to adapt only after measured ten-second windows. */
    private fun measureSpeedPlayback() {
        speedMeasureJob?.cancel()
        val generation = ++speedMeasureGeneration
        speedMeasureProcessedFrames.set(0)
        speedMeasureDropped.set(0)
        speedCleanWindows = 0
        if (requestedSpeed <= 1.0) return
        val player = exoPlayer ?: return
        if (!player.isPlaying) return
        speedMeasureJob = scope.launch {
            while (!destroyed && generation == speedMeasureGeneration && exoPlayer === player && requestedSpeed > 1.0 && player.isPlaying) {
                val measuredSpeed = speed
                speedMeasureProcessedFrames.set(0)
                speedMeasureDropped.set(0)
                val startedAt = android.os.SystemClock.elapsedRealtime()
                delay(PlaybackSpeedPolicy.WINDOW_MS)
                if (destroyed || generation != speedMeasureGeneration || exoPlayer !== player) break
                val elapsed = android.os.SystemClock.elapsedRealtime() - startedAt
                val sampledFrames = speedMeasureProcessedFrames.get()
                val dropped = speedMeasureDropped.get()
                // Media3 reports offset samples for rendered, skipped and dropped frames.
                val rendered = (sampledFrames - dropped).coerceAtLeast(0)
                val decision = PlaybackSpeedPolicy.evaluate(speed, requestedSpeed, rendered, dropped, speedCleanWindows, elapsed)
                speedCleanWindows = decision.cleanWindows
                Log.i("PandaTV", "[speed] requested=${requestedSpeed}x rate=${measuredSpeed}x next=${decision.speed}x elapsedMs=$elapsed renderedFrames=$rendered droppedFrames=$dropped")
                if (decision.changed) {
                    speed = decision.speed
                    player.setPlaybackParameters(player.playbackParameters.withSpeed(speed.toFloat()))
                    syncButtons()
                    showOsd(TvIcon.SPEED, "${Rules.speedLabel(measuredSpeed)} → ${Rules.speedLabel(speed)}")
                }
            }
        }
    }

    private fun changeQuality(next: Quality) {
        if (next == (actualQuality ?: playbackData?.quality ?: quality)) return
        quality = next
        PlaybackPreferences.quality = quality
        exoPlayer?.let { if (it.currentPosition > 0L) resumeAtSec = it.currentPosition / 1000.0 }
        loadAndStart(retry = false, fromSource = null)
    }

    private fun nextEpisode(): Int? = mediaItem?.let { Rules.nextEpisode(it, episode) }

    private fun hasNextEpisode(): Boolean = nextEpisode() != null

    private fun advanceToNext(fromButton: Boolean = false) {
        val target = nextEpisode() ?: return
        if (autoAdvanced) return
        val player = exoPlayer
        val source = playbackData
        val series = source?.chapterSeriesKey
        if (fromButton && sourceStarted && playingEpisode == episode && player != null && !outroSkipped &&
            series != null && source.outro == null && manualOutroLength == null && nav.app.userStore.get().settings.skipIntro) {
            chapterHistory.recordClosing(series, episode, player.duration / 1000.0, (player.duration - player.currentPosition) / 1000.0)
        }
        autoAdvanced = true
        selectEpisode(target)
    }

    private fun selectEpisode(targetEpisode: Int) {
        saveHistory()
        startedPlayback = false
        episode = targetEpisode
        resumeAtSec = 0.0
        playRequested = true
        failedCandidates.clear()
        switchEvents.clear()
        bufferSamples.clear()
        bufferScene = "playing"
        closePanel()
        loadAndStart(retry = false, fromSource = null)
    }

    private fun saveHistory() {
        val item = mediaItem ?: return
        val p = exoPlayer ?: return
        if (!startedPlayback || p.duration <= 0L) return
        val recordedEpisode = playingEpisode ?: return
        val posSec = p.currentPosition.coerceAtLeast(0L) / 1000.0
        val durSec = p.duration / 1000.0
        val entry = Rules.historyRecord(item.id, recordedEpisode, posSec, durSec, Rules.nextEpisode(item, recordedEpisode), item.episodeKeys)
            .copy(at = System.currentTimeMillis())
        lastSavedAt = System.currentTimeMillis()
        nav.saveUser(StateAction.RecordHistory(entry))
    }

    private fun syncDanmu() {
        Theme.setPillSelected(danmuBtn, danmu.mode != DanmuMode.OFF)
        if (panelMode == Panel.DANMU) panelCaption.text = danmu.status
    }

    private fun loadDanmu(retry: Boolean = false) {
        val item = mediaItem ?: return
        if (sourceStarted && playingEpisode == episode) danmu.load(item, episode, retry)
    }

    private fun stepDanmuSize(delta: Int, wrap: Boolean = false) {
        val sizes = DanmuSize.entries
        val nextIndex = danmu.size.ordinal + delta
        val target = when {
            nextIndex in sizes.indices -> sizes[nextIndex]
            wrap -> sizes.first()
            else -> return
        }
        danmu.chooseSize(target)
        if (panelMode == Panel.DANMU) {
            val row = sideGrid.findViewHolderForAdapterPosition(DanmuMode.entries.size)?.itemView as? LinearLayout
            if (row != null) bindDanmuSizeRow(row)
            else sideGrid.adapter?.notifyItemChanged(DanmuMode.entries.size)
        }
    }

    private fun danmuSizeRowView(): LinearLayout = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        isFocusable = true
        isFocusableInTouchMode = true
        isClickable = true
        setPadding(Theme.dp(ctx, 14), Theme.dp(ctx, 8), Theme.dp(ctx, 14), Theme.dp(ctx, 8))
        background = Theme.focusBox(
            ctx,
            normalBg = Theme.FILL,
            focusedBg = Theme.INK_850,
            normalStroke = 0,
            focusedStroke = Theme.BAMBOO_400,
            radiusDp = 12,
        )
        layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        Theme.focusScale(this, 1.012f)
    }

    private fun bindDanmuSizeRow(row: LinearLayout) {
        row.removeAllViews()
        val sizes = DanmuSize.entries
        val current = danmu.size
        val smaller = sizes.getOrNull(current.ordinal - 1)
        val larger = sizes.getOrNull(current.ordinal + 1)
        row.addView(
            Theme.label(ctx, "字号", sp = 14.5f, color = Theme.PAPER_100),
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f).apply {
                rightMargin = Theme.dp(ctx, 12)
            },
        )
        val value = Theme.label(ctx, current.label, sp = 14f, bold = true, maxLines = 1).apply {
            gravity = Gravity.CENTER
            minWidth = Theme.sp(ctx, 56f)
        }
        val arrows = LinearLayout(ctx).apply {
            gravity = Gravity.CENTER_VERTICAL
            val iconSize = Theme.dp(ctx, 20)
            val arrowPad = Theme.dp(ctx, 6)
            val leftArrow = FrameLayout(ctx).apply {
                isFocusable = false
                isClickable = smaller != null
                setPadding(arrowPad, arrowPad, arrowPad, arrowPad)
                addView(TvIconView(ctx, TvIcon.CHEVRON_LEFT, if (smaller != null) Theme.BAMBOO_400 else Theme.PAPER_32), FrameLayout.LayoutParams(iconSize, iconSize, Gravity.CENTER))
                setOnClickListener { if (panelMode == Panel.DANMU) stepDanmuSize(-1) }
            }
            val rightArrow = FrameLayout(ctx).apply {
                isFocusable = false
                isClickable = larger != null
                setPadding(arrowPad, arrowPad, arrowPad, arrowPad)
                addView(TvIconView(ctx, TvIcon.CHEVRON_RIGHT, if (larger != null) Theme.BAMBOO_400 else Theme.PAPER_32), FrameLayout.LayoutParams(iconSize, iconSize, Gravity.CENTER))
                setOnClickListener { if (panelMode == Panel.DANMU) stepDanmuSize(1) }
            }
            addView(leftArrow)
            addView(value)
            addView(rightArrow)
        }
        val dots = LinearLayout(ctx).apply {
            val diameter = Theme.dp(ctx, 6)
            val gap = Theme.dp(ctx, 3)
            for (option in sizes) {
                val active = option == current
                val dot = View(ctx).apply {
                    background = Theme.box(if (active) Theme.BAMBOO_400 else Theme.PAPER_32, radiusDp = 999, ctx = ctx)
                }
                addView(dot, LinearLayout.LayoutParams(diameter, diameter).apply {
                    setMargins(gap, 0, gap, 0)
                })
            }
        }
        val control = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val wrap = ViewGroup.LayoutParams.WRAP_CONTENT
            addView(arrows, LinearLayout.LayoutParams(wrap, wrap))
            addView(dots, LinearLayout.LayoutParams(wrap, wrap).apply { topMargin = Theme.dp(ctx, 4) })
        }
        row.addView(control)
        row.setOnClickListener {
            if (panelMode == Panel.DANMU) stepDanmuSize(1, wrap = true)
        }
    }

    private fun openPanel(mode: Panel, anchor: View) {
        val title: String
        var count: Int
        val selected: Int
        val label: (Int) -> String
        val pick: (Int) -> Unit
        panelColumns = 1
        when (mode) {
            Panel.DANMU -> {
                val modes = DanmuMode.entries
                selected = danmu.mode.ordinal
                count = modes.size + if (danmu.mode == DanmuMode.OFF) 0 else 2
                title = "弹幕"
                label = { index ->
                    when {
                        index < modes.size -> modes[index].label
                        else -> "重新匹配"
                    }
                }
                pick = { index ->
                    if (index < modes.size) {
                        danmu.choose(modes[index])
                        loadDanmu(retry = false)
                        count = modes.size + if (danmu.mode == DanmuMode.OFF) 0 else 2
                        panelCaption.text = danmu.status
                        sideGrid.adapter?.notifyDataSetChanged()
                        sideGrid.selectedPosition = index.coerceIn(0, count - 1)
                        sideGrid.post { if (!destroyed && panelMode == Panel.DANMU) sideGrid.requestFocus() }
                    } else {
                        loadDanmu(retry = true)
                        panelCaption.text = danmu.status
                    }
                }
            }
            Panel.EPISODES -> {
                val item = mediaItem ?: return
                val numbers = Rules.playableEpisodes(item)
                count = numbers.size
                selected = numbers.indexOf(episode)
                title = Copy.Player.EPISODES
                if (numbers.none { !item.episodeTitles?.getOrNull(it - 1).isNullOrBlank() }) {
                    panelColumns = if (Theme.fontScale(ctx) > 1f || (numbers.maxOrNull() ?: 0) > 999) 3 else 4
                }
                label = { index ->
                    val ep = numbers[index]
                    val name = Rules.episodeLabel(item, ep)
                    item.episodeTitles?.getOrNull(ep - 1)?.takeIf { it.isNotBlank() }?.let { "$name · $it" } ?: name
                }
                pick = { if (it != selected) selectEpisode(numbers[it]) }
            }
            Panel.LINES -> {
                val sources = playSources ?: return
                val current = sources.list.indexOfFirst { it.key == sources.current }
                count = sources.list.size + 1
                selected = if (!sources.manual) 0 else if (current >= 0) current + 1 else -1
                title = Copy.Extra.LINE
                label = { index -> if (index == 0) Copy.Extra.AUTOMATIC_LINE else sources.list[index - 1].name }
                pick = { index ->
                    if (index != selected || errorBox.visibility == View.VISIBLE) {
                        exoPlayer?.let { if (it.currentPosition > 0L) resumeAtSec = it.currentPosition / 1000.0 }
                        showOsd(TvIcon.REFRESH, Copy.Extra.SWITCHING_LINE)
                        failedCandidates.clear()
                        loadAndStart(retry = false, fromSource = sources.list.getOrNull(index - 1)?.key, automatic = index == 0)
                    }
                }
            }
            Panel.QUALITY -> {
                val qualities = playbackData?.qualities ?: return
                count = qualities.size
                selected = qualities.indexOf(actualQuality ?: playbackData?.quality ?: quality)
                title = Copy.Player.QUALITY
                label = { qualities[it].label }
                pick = { changeQuality(qualities[it]) }
            }
            Panel.SPEED -> {
                count = Constants.SPEEDS.size
                selected = Constants.SPEEDS.indexOf(requestedSpeed)
                title = Copy.Player.SPEED
                label = { Rules.speedLabel(Constants.SPEEDS[it]) }
                pick = { changeSpeed(Constants.SPEEDS[it]) }
            }
        }
        if (count < 1) return
        val opening = panelMode != mode
        panelMode = mode
        lastPanelAnchor = anchor
        idleJob?.cancel()
        hideUpNext(restoreFocus = false)
        osdBox.visibility = View.GONE
        topShade.visibility = View.INVISIBLE
        bottomShade.visibility = View.INVISIBLE
        if (mode == Panel.DANMU) danmu.showControls(false)
        panelScrim.visibility = View.VISIBLE
        sideTitleTv.text = title
        panelCaption.text = when (mode) {
            Panel.EPISODES -> "${mediaItem?.title.orEmpty()}  ·  共 $count ${mediaItem?.unit ?: "集"}"
            Panel.DANMU -> danmu.status
            Panel.LINES -> playSources?.let { srcs -> srcs.list.firstOrNull { it.key == srcs.current }?.name } ?: titleTv.text
            else -> titleTv.text
        }
        sidePanel.layoutParams = sidePanel.layoutParams.apply {
            width = Theme.dp(ctx, if (mode == Panel.EPISODES) 405 else 356)
        }
        sideGrid.setNumColumns(panelColumns)
        sideGrid.adapter = object : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
            override fun getItemCount(): Int = count
            override fun getItemViewType(position: Int): Int =
                if (mode == Panel.DANMU && danmu.mode != DanmuMode.OFF && position == DanmuMode.entries.size) 1 else 0

            override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder =
                object : RecyclerView.ViewHolder(if (viewType == 1) danmuSizeRowView() else panelRowView(panelColumns > 1)) {}

            override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
                if (holder.itemViewType == 1) {
                    bindDanmuSizeRow(holder.itemView as LinearLayout)
                    return
                }
                val row = holder.itemView as TextView
                row.isSelected = if (mode == Panel.DANMU) position == danmu.mode.ordinal else position == selected
                val name = label(position)
                row.text = if (row.isSelected && mode != Panel.EPISODES) "$name ✓" else name
                row.setOnClickListener {
                    if (panelMode == mode) {
                        if (mode != Panel.DANMU) closePanel()
                        pick(position)
                    }
                }
            }
        }
        sidePanel.visibility = View.VISIBLE
        sidePanel.animate().cancel()
        val motion = opening && TvMotion.enabled(ctx)
        sidePanel.alpha = if (motion) 0.85f else 1f
        sidePanel.translationX = if (motion) Theme.dp(ctx, 14).toFloat() else 0f
        if (motion) sidePanel.animate().alpha(1f).translationX(0f).setDuration(135L).setInterpolator(Theme.decelerate).start()
        refreshTimelineUi()
        sideGrid.selectedPosition = selected.coerceAtLeast(0)
        sideGrid.requestFocus()
        sideGrid.post {
            if (!destroyed && panelMode == mode && !sideGrid.hasFocus()) sideGrid.requestFocus()
        }
    }

    private fun closePanel(restoreFocus: Boolean = true) {
        if (panelMode == null) return
        panelMode = null
        sidePanel.animate().cancel()
        sidePanel.visibility = View.GONE
        sidePanel.alpha = 1f
        sidePanel.translationX = 0f
        sideGrid.adapter = null
        panelScrim.visibility = View.GONE
        val target = lastPanelAnchor?.takeIf { it.visibility == View.VISIBLE } ?: playPauseBtn
        lastPanelAnchor = null
        if (restoreFocus && errorBox.visibility == View.VISIBLE) target.requestFocus()
        else if (restoreFocus) showOverlay(target)
    }

    private fun panelRowView(compact: Boolean): TextView = Theme.optionLabel(ctx, if (compact) 13f else 14.5f, Theme.FILL).apply {
        if (!compact) {
            gravity = Gravity.START or Gravity.CENTER_VERTICAL
            setPadding(Theme.dp(ctx, 14), 0, Theme.dp(ctx, 14), 0)
        }
        layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Theme.dp(ctx, if (compact) 38 else 44))
    }

    private fun showOverlay(focusTarget: View? = null) {
        if (panelMode != null || picture.isOpen) return
        val wasVisible = overlayVisible
        val controlsHaveFocus = topShade.hasFocus() || bottomShade.hasFocus() || upNextBox.hasFocus()
        val target = focusTarget ?: if (!wasVisible || !controlsHaveFocus) defaultControl() else null
        setOverlayVisible(true, focusTarget = target)
        scheduleIdleHide()
    }

    private fun defaultControl() = lastControl?.takeIf { it.visibility == View.VISIBLE && it.isEnabled } ?: playPauseBtn

    private fun setOverlayVisible(visible: Boolean, focusTarget: View? = if (visible) defaultControl() else null) {
        if (!visible && overlayVisible) lastControl = topShade.findFocus() ?: bottomShade.findFocus() ?: lastControl
        overlayVisible = visible
        danmu.showControls(visible)
        val vis = if (visible) View.VISIBLE else View.GONE
        val wasVisible = bottomShade.visibility == View.VISIBLE
        topShade.visibility = vis
        bottomShade.visibility = vis
        refreshTimelineUi()
        if (visible) {
            if (!wasVisible) {
                Theme.reveal(topShade, -Theme.dp(ctx, 4))
                Theme.reveal(bottomShade, Theme.dp(ctx, 4))
            }
            focusTarget?.let { target ->
                target.post {
                    if (!destroyed && overlayVisible && panelMode == null && errorBox.visibility != View.VISIBLE && target.isShown && !target.hasFocus()) {
                        if (target.isEnabled) target.requestFocus() else playPauseBtn.requestFocus()
                    }
                }
            }
            scheduleIdleHide()
        } else {
            idleJob?.cancel()
        }
    }

    private fun scheduleIdleHide() {
        idleJob?.cancel()
        idleJob = scope.launch {
            delay(Constants.PLAYER_IDLE_MS)
            if (!destroyed && overlayVisible && panelMode == null && errorBox.visibility != View.VISIBLE &&
                exoPlayer?.isPlaying == true && !userSeeking
            ) {
                setOverlayVisible(false)
            }
        }
    }

    private fun showOsd(icon: TvIcon, text: String) {
        if (!screenShown || panelMode != null || errorBox.visibility == View.VISIBLE) return
        osdIcon.setIcon(icon)
        osdTv.text = text
        osdBox.visibility = View.VISIBLE
        osdJob?.cancel()
        osdJob = scope.launch {
            delay(Constants.OSD_MS)
            if (!destroyed) osdBox.visibility = View.GONE
        }
    }
}
