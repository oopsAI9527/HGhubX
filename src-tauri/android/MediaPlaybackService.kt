package com.hghubx.app

import android.app.ForegroundServiceStartNotAllowedException
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import java.lang.ref.WeakReference
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import org.json.JSONObject

/**
 * Native Android MediaSession + Notification.MediaStyle foreground service for standard HGhubX.
 *
 * Uses only Android framework APIs (zero extra Gradle/Maven dependencies) so Quick Settings and
 * Lockscreen media controls work across Android 7-16 (API 24-36) while keeping background audio
 * alive only when the user opts into Background Playback.
 */
class MediaPlaybackService : Service() {

  private data class MediaSessionState(
    val title: String,
    val artist: String,
    val album: String,
    val playing: Boolean,
    val positionMs: Long,
    val durationMs: Long,
    val playbackRate: Float,
    val canPrev: Boolean,
    val canNext: Boolean,
    val backgroundPlay: Boolean,
    val resumeAvailable: Boolean,
    val artworkKey: String,
    val artworkBase64: String,
    val channelLabel: String,
    val playLabel: String,
    val pauseLabel: String,
    val nextLabel: String,
    val prevLabel: String,
  )

  private object Api31Guard {
    fun isStartNotAllowed(error: Throwable): Boolean {
      return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
        error is ForegroundServiceStartNotAllowedException
    }
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var mediaSession: MediaSession? = null
  private var notificationManager: NotificationManager? = null
  private var playbackReceiverRegistered = false
  private var isForeground = false
  private var destroyed = false
  private var currentState: MediaSessionState? = null
  private var currentArtworkKey = ""
  private var currentArtworkBitmap: Bitmap? = null
  private var currentArtworkBitmapVersion = 0
  private var lastChannelName = ""
  private var lastMetadataDigest = ""
  private var lastNotificationDigest = ""
  private var hasAppliedPlaybackState = false
  private var lastPbState = PlaybackState.STATE_NONE
  private var lastPbActions = 0L
  private var lastPbSpeed = 0f
  private var lastPbPosMs = 0L
  private var lastPbUpdatedAtElapsed = 0L
  private var pausedTeardownScheduled = false

  private val demoteForegroundRunnable = Runnable {
    if (destroyed) return@Runnable
    val state = currentState ?: return@Runnable
    if (!state.playing && isForeground) {
      stopForegroundCompat(removeNotification = false)
      notifySafely(buildNotification(state))
    }
  }

  private val pausedTeardownRunnable = Runnable {
    pausedTeardownScheduled = false
    if (destroyed) return@Runnable
    val state = currentState ?: return@Runnable
    if (!state.playing) {
      teardownAndStop()
    }
  }

  // AudioFocus is intentionally NOT requested here: Chromium WebView already owns Android
  // AudioFocus via org.chromium.content.browser.AudioFocusDelegate inside the same process.
  // Registering a second AUDIOFOCUS_GAIN client here causes Android MediaFocusControl to evict
  // WebView (or this service when unmuting) with AUDIOFOCUS_LOSS (-1), silently pausing playback.
  // Keep ACTION_AUDIO_BECOMING_NOISY so unplugging headphones/Bluetooth still pauses cleanly.
  private val playbackReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      if (destroyed) return
      val state = currentState ?: return
      when (intent?.action) {
        AudioManager.ACTION_AUDIO_BECOMING_NOISY -> {
          // A route change must also cancel a pending background recovery.
          if (state.playing || (state.backgroundPlay && !state.resumeAvailable)) dispatchAction("pause")
        }
        Intent.ACTION_SCREEN_OFF -> {
          // Home may have stopped the Activity long before the display turns off.
          if (state.backgroundPlay && !state.resumeAvailable) dispatchAction("screen_off")
        }
      }
    }
  }

  private val sessionCallback = object : MediaSession.Callback() {
    override fun onPlay() {
      prepareResume()
      dispatchAction("play")
    }

    override fun onPause() {
      dispatchAction("pause")
    }

    override fun onSkipToNext() {
      dispatchAction("next")
    }

    override fun onSkipToPrevious() {
      dispatchAction("prev")
    }

    override fun onSeekTo(pos: Long) {
      dispatchAction("seekTo", positionMs = pos.coerceAtLeast(0L))
    }

    override fun onFastForward() {
      dispatchAction("seekBy", deltaMs = DEFAULT_SEEK_STEP_MS)
    }

    override fun onRewind() {
      dispatchAction("seekBy", deltaMs = -DEFAULT_SEEK_STEP_MS)
    }

    override fun onStop() {
      dispatchAction("stop")
      teardownAndStop()
    }
  }

  override fun onCreate() {
    super.onCreate()
    destroyed = false
    notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    ensureNotificationChannel()

    val session = MediaSession(this, "HGhubXMediaSession").apply {
      setCallback(sessionCallback, mainHandler)
      isActive = true
    }
    mediaSession = session

    try {
      val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY).apply {
        addAction(Intent.ACTION_SCREEN_OFF)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        registerReceiver(playbackReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        @Suppress("DEPRECATION")
        registerReceiver(playbackReceiver, filter)
      }
      playbackReceiverRegistered = true
    } catch (_: Throwable) {
      playbackReceiverRegistered = false
    }

    synchronized(lock) {
      activeService = WeakReference(this)
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val foregroundStart = intent?.getBooleanExtra(EXTRA_FOREGROUND_START, false) == true
    when (intent?.action) {
      ACTION_PLAY -> {
        prepareResume(foregroundStart)
        dispatchAction("play")
        return START_NOT_STICKY
      }
      ACTION_PAUSE -> {
        dispatchAction("pause")
        if (foregroundStart) ensureForegroundSatisfaction()
        return START_NOT_STICKY
      }
      ACTION_TOGGLE -> {
        prepareResume(foregroundStart)
        dispatchAction("toggle")
        return START_NOT_STICKY
      }
      ACTION_NEXT -> {
        dispatchAction("next")
        if (foregroundStart) ensureForegroundSatisfaction()
        return START_NOT_STICKY
      }
      ACTION_PREV -> {
        dispatchAction("prev")
        if (foregroundStart) ensureForegroundSatisfaction()
        return START_NOT_STICKY
      }
      ACTION_STOP -> {
        dispatchAction("stop")
        if (foregroundStart) ensureForegroundSatisfaction()
        teardownAndStop()
        return START_NOT_STICKY
      }
    }

    val state = synchronized(lock) { pendingState }
    if (state == null) {
      if (foregroundStart) ensureForegroundSatisfaction()
      teardownAndStop()
      return START_NOT_STICKY
    }
    applyState(state, forceForeground = foregroundStart, forcePosition = true)
    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    dispatchAction("stop")
    teardownAndStop()
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    destroyed = true
    mainHandler.removeCallbacks(demoteForegroundRunnable)
    mainHandler.removeCallbacks(pausedTeardownRunnable)
    pausedTeardownScheduled = false
    synchronized(lock) {
      if (activeService?.get() === this) {
        activeService = null
      }
    }
    if (playbackReceiverRegistered) {
      playbackReceiverRegistered = false
      try {
        unregisterReceiver(playbackReceiver)
      } catch (_: Throwable) {}
    }
    stopForegroundCompat(removeNotification = true)
    try {
      notificationManager?.cancel(NOTIFICATION_ID)
    } catch (_: Throwable) {}
    try {
      mediaSession?.isActive = false
      mediaSession?.setCallback(null)
      mediaSession?.release()
    } catch (_: Throwable) {}
    mediaSession = null
    currentState = null
    currentArtworkKey = ""
    currentArtworkBitmap = null
    currentArtworkBitmapVersion = 0
    lastMetadataDigest = ""
    lastNotificationDigest = ""
    hasAppliedPlaybackState = false
    super.onDestroy()
  }

  // Session callbacks (including Bluetooth) need the same promotion as notification actions
  // before WebView requests audio focus. Keep the pause deadline if playback never starts.
  private fun prepareResume(foregroundStart: Boolean = false) {
    val state = currentState
    if (foregroundStart || (!isForeground && state?.resumeAvailable == true)) {
      ensureForegroundSatisfaction()
    }
    if (isForeground && state?.playing == false) {
      mainHandler.removeCallbacks(demoteForegroundRunnable)
      mainHandler.postDelayed(demoteForegroundRunnable, FOREGROUND_DEMOTE_GRACE_MS)
    }
  }

  private fun ensureForegroundSatisfaction() {
    val state = currentState ?: synchronized(lock) { pendingState }
    val notification = if (state != null) buildNotification(state) else buildFallbackNotification()
    lastNotificationDigest = ""
    promoteToForeground(notification)
  }

  private fun applyState(
    state: MediaSessionState,
    forceForeground: Boolean = false,
    forcePosition: Boolean = false,
  ) {
    if (destroyed) return
    // Only a change of pause policy may restart this deadline. Position/artwork updates must not.
    if (pausedTeardownScheduled && currentState?.resumeAvailable != state.resumeAvailable) {
      mainHandler.removeCallbacks(pausedTeardownRunnable)
      pausedTeardownScheduled = false
    }
    currentState = state

    if (state.artworkKey.isEmpty()) {
      if (currentArtworkKey.isNotEmpty() || currentArtworkBitmap != null) {
        currentArtworkKey = ""
        currentArtworkBitmap = null
        currentArtworkBitmapVersion += 1
      }
    } else if (state.artworkKey != currentArtworkKey) {
      currentArtworkKey = state.artworkKey
      if (currentArtworkBitmap != null) {
        currentArtworkBitmap = null
        currentArtworkBitmapVersion += 1
      }
      if (state.artworkBase64.isNotEmpty()) {
        val targetKey = state.artworkKey
        val encoded = state.artworkBase64
        artworkExecutor.execute {
          val decoded = decodeBoundedArtwork(encoded)
          mainHandler.post {
            if (destroyed || currentArtworkKey != targetKey) {
              decoded?.recycle()
              return@post
            }
            if (decoded != null) {
              currentArtworkBitmap = decoded
              currentArtworkBitmapVersion += 1
              refreshSessionAndNotification(forceForeground = false, forcePosition = false)
            }
          }
        }
      }
    }

    refreshSessionAndNotification(forceForeground = forceForeground, forcePosition = forcePosition)
  }

  private fun refreshSessionAndNotification(forceForeground: Boolean, forcePosition: Boolean) {
    val state = currentState ?: return
    val session = mediaSession ?: return
    ensureNotificationChannel(state.channelLabel)
    updateMediaSessionMetadataIfChanged(session, state)
    updatePlaybackStateIfChanged(session, state, forcePosition)

    val notificationDigest = buildNotificationDigest(state)
    var notificationChanged = notificationDigest != lastNotificationDigest

    if (state.playing || forceForeground) {
      mainHandler.removeCallbacks(demoteForegroundRunnable)
      if (pausedTeardownScheduled) {
        pausedTeardownScheduled = false
        mainHandler.removeCallbacks(pausedTeardownRunnable)
      }
      if (!isForeground || forceForeground) {
        val notification = buildNotification(state)
        if (!promoteToForeground(notification)) {
          notifySafely(notification)
        }
        lastNotificationDigest = notificationDigest
      } else if (notificationChanged) {
        // Already foreground: update notification in-place without re-invoking startForeground().
        notifySafely(buildNotification(state))
        lastNotificationDigest = notificationDigest
      }
    } else {
      if (isForeground) {
        mainHandler.removeCallbacks(demoteForegroundRunnable)
        if (state.backgroundPlay) {
          // Hold foreground briefly across background track/episode buffering so Android 12-16
          // does not block re-promoting when the next stream starts playing.
          mainHandler.postDelayed(demoteForegroundRunnable, FOREGROUND_DEMOTE_GRACE_MS)
        } else {
          stopForegroundCompat(removeNotification = false)
          notificationChanged = true
        }
      }
      if (notificationChanged) {
        notifySafely(buildNotification(state))
        lastNotificationDigest = notificationDigest
      }
      if (!pausedTeardownScheduled) {
        pausedTeardownScheduled = true
        mainHandler.removeCallbacks(pausedTeardownRunnable)
        val timeout = if (state.resumeAvailable) BACKGROUND_CONTROLS_MS else PAUSED_SESSION_TEARDOWN_MS
        mainHandler.postDelayed(pausedTeardownRunnable, timeout)
      }
    }
  }

  private fun buildMetadataDigest(state: MediaSessionState): String {
    return "${state.title}\u0000${state.artist}\u0000${state.album}\u0000${state.durationMs}\u0000$currentArtworkKey\u0000$currentArtworkBitmapVersion"
  }

  private fun buildNotificationDigest(state: MediaSessionState): String {
    return "${state.title}\u0000${state.artist}\u0000${state.album}\u0000${state.playing}\u0000${state.canPrev}\u0000${state.canNext}\u0000${state.channelLabel}\u0000${state.playLabel}\u0000${state.pauseLabel}\u0000${state.nextLabel}\u0000${state.prevLabel}\u0000$currentArtworkKey\u0000$currentArtworkBitmapVersion"
  }

  private fun updateMediaSessionMetadataIfChanged(session: MediaSession, state: MediaSessionState) {
    val digest = buildMetadataDigest(state)
    if (digest == lastMetadataDigest) return
    val metaBuilder = MediaMetadata.Builder()
      .putString(MediaMetadata.METADATA_KEY_TITLE, state.title)
    if (state.artist.isNotEmpty()) {
      metaBuilder.putString(MediaMetadata.METADATA_KEY_ARTIST, state.artist)
    }
    if (state.album.isNotEmpty()) {
      metaBuilder.putString(MediaMetadata.METADATA_KEY_ALBUM, state.album)
    }
    if (state.durationMs > 0L) {
      metaBuilder.putLong(MediaMetadata.METADATA_KEY_DURATION, state.durationMs)
    }
    val art = currentArtworkBitmap
    if (art != null && !art.isRecycled) {
      metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, art)
      metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ART, art)
    }
    try {
      session.setMetadata(metaBuilder.build())
      lastMetadataDigest = digest
    } catch (_: Throwable) {}
  }

  private fun updatePlaybackStateIfChanged(
    session: MediaSession,
    state: MediaSessionState,
    forcePosition: Boolean,
  ) {
    var actions = PlaybackState.ACTION_PLAY or
      PlaybackState.ACTION_PAUSE or
      PlaybackState.ACTION_PLAY_PAUSE or
      PlaybackState.ACTION_STOP
    if (!state.resumeAvailable && state.durationMs > 0L) {
      actions = actions or PlaybackState.ACTION_SEEK_TO
    }
    if (state.canPrev) {
      actions = actions or PlaybackState.ACTION_SKIP_TO_PREVIOUS
    }
    if (state.canNext) {
      actions = actions or PlaybackState.ACTION_SKIP_TO_NEXT
    }
    val pbState = if (state.playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED
    val speed = if (state.playing) state.playbackRate else 0f
    val nowElapsed = SystemClock.elapsedRealtime()
    val coreChanged = !hasAppliedPlaybackState ||
      pbState != lastPbState ||
      actions != lastPbActions ||
      speed != lastPbSpeed
    val needsUpdate = if (coreChanged || forcePosition) {
      true
    } else {
      val elapsed = (nowElapsed - lastPbUpdatedAtElapsed).coerceAtLeast(0L)
      val expectedPos = if (lastPbState == PlaybackState.STATE_PLAYING) {
        lastPbPosMs + (elapsed * lastPbSpeed).toLong()
      } else {
        lastPbPosMs
      }
      val driftThreshold = if (state.playing) POSITION_DRIFT_THRESHOLD_MS else PAUSED_POSITION_DRIFT_THRESHOLD_MS
      abs(state.positionMs - expectedPos) >= driftThreshold
    }
    if (needsUpdate) {
      val playbackState = PlaybackState.Builder()
        .setActions(actions)
        .setState(pbState, state.positionMs, speed, nowElapsed)
        .build()
      try {
        session.setPlaybackState(playbackState)
        hasAppliedPlaybackState = true
        lastPbState = pbState
        lastPbActions = actions
        lastPbSpeed = speed
        lastPbPosMs = state.positionMs
        lastPbUpdatedAtElapsed = nowElapsed
      } catch (_: Throwable) {}
    }
    if (state.playing) {
      try {
        if (!session.isActive) session.isActive = true
      } catch (_: Throwable) {}
    }
  }

  private fun ensureNotificationChannel(channelName: String = DEFAULT_CHANNEL_LABEL) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val resolvedName = channelName.ifEmpty { DEFAULT_CHANNEL_LABEL }
    if (resolvedName == lastChannelName) return
    val manager = notificationManager ?: return
    val channel = NotificationChannel(
      CHANNEL_ID,
      resolvedName,
      NotificationManager.IMPORTANCE_LOW,
    ).apply {
      setShowBadge(false)
      lockscreenVisibility = Notification.VISIBILITY_PUBLIC
      setSound(null, null)
      enableVibration(false)
    }
    try {
      manager.createNotificationChannel(channel)
      lastChannelName = resolvedName
    } catch (_: Throwable) {}
  }

  private fun buildNotification(state: MediaSessionState): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }

    val smallIcon = if (state.playing) {
      android.R.drawable.ic_media_play
    } else {
      android.R.drawable.ic_media_pause
    }
    val contentIntent = buildContentIntent()
    val deleteIntent = buildServiceIntent(ACTION_STOP, REQ_STOP)

    builder
      .setSmallIcon(smallIcon)
      .setContentTitle(state.title)
      .setContentText(state.artist.ifEmpty { state.album })
      .setContentIntent(contentIntent)
      .setDeleteIntent(deleteIntent)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setOngoing(state.playing)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setCategory(Notification.CATEGORY_TRANSPORT)

    if (state.artist.isNotEmpty() && state.album.isNotEmpty()) {
      builder.setSubText(state.album)
    }
    val art = currentArtworkBitmap
    if (art != null && !art.isRecycled) {
      builder.setLargeIcon(art)
    }

    var actionCount = 0
    if (state.canPrev) {
      builder.addAction(
        Notification.Action.Builder(
          Icon.createWithResource(this, android.R.drawable.ic_media_previous),
          state.prevLabel,
          buildServiceIntent(ACTION_PREV, REQ_PREV, foreground = true),
        ).build(),
      )
      actionCount += 1
    }

    val toggleIcon = if (state.playing) {
      android.R.drawable.ic_media_pause
    } else {
      android.R.drawable.ic_media_play
    }
    val toggleLabel = if (state.playing) state.pauseLabel else state.playLabel
    val toggleAction = if (state.playing) ACTION_PAUSE else ACTION_PLAY
    val toggleReq = if (state.playing) REQ_PAUSE else REQ_PLAY
    builder.addAction(
      Notification.Action.Builder(
        Icon.createWithResource(this, toggleIcon),
        toggleLabel,
        buildServiceIntent(toggleAction, toggleReq, foreground = !state.playing),
      ).build(),
    )
    actionCount += 1

    if (state.canNext) {
      builder.addAction(
        Notification.Action.Builder(
          Icon.createWithResource(this, android.R.drawable.ic_media_next),
          state.nextLabel,
          buildServiceIntent(ACTION_NEXT, REQ_NEXT, foreground = true),
        ).build(),
      )
      actionCount += 1
    }

    val style = Notification.MediaStyle()
    mediaSession?.sessionToken?.let { style.setMediaSession(it) }
    val compactIndices = IntArray(actionCount.coerceIn(1, 3)) { it }
    style.setShowActionsInCompactView(*compactIndices)
    builder.setStyle(style)

    return builder.build()
  }

  private fun buildFallbackNotification(): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle("HGhubX")
      .setContentIntent(buildContentIntent())
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .build()
  }

  private fun buildContentIntent(): PendingIntent {
    val intent = Intent(this, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    return PendingIntent.getActivity(
      this,
      REQ_CONTENT,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun buildServiceIntent(action: String, requestCode: Int, foreground: Boolean = false): PendingIntent {
    val intent = Intent(this, MediaPlaybackService::class.java).setAction(action)
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    if (foreground && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      intent.putExtra(EXTRA_FOREGROUND_START, true)
      return PendingIntent.getForegroundService(this, requestCode, intent, flags)
    }
    return PendingIntent.getService(this, requestCode, intent, flags)
  }

  private fun promoteToForeground(notification: Notification): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        startForeground(
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      isForeground = true
      true
    } catch (e: SecurityException) {
      isForeground = false
      false
    } catch (e: IllegalStateException) {
      // Includes ForegroundServiceStartNotAllowedException on Android 12+ (API 31+).
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && Api31Guard.isStartNotAllowed(e)) {
        isForeground = false
      } else {
        isForeground = false
      }
      false
    } catch (_: Throwable) {
      isForeground = false
      false
    }
  }

  private fun notifySafely(notification: Notification) {
    try {
      notificationManager?.notify(NOTIFICATION_ID, notification)
    } catch (_: SecurityException) {
      // POST_NOTIFICATIONS denied on Android 13+; keep MediaSession functional without crashing.
    } catch (_: Throwable) {}
  }

  private fun stopForegroundCompat(removeNotification: Boolean) {
    if (!isForeground) return
    isForeground = false
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        stopForeground(if (removeNotification) STOP_FOREGROUND_REMOVE else STOP_FOREGROUND_DETACH)
      } else {
        @Suppress("DEPRECATION")
        stopForeground(removeNotification)
      }
    } catch (_: Throwable) {}
  }

  private fun teardownAndStop() {
    mainHandler.removeCallbacks(demoteForegroundRunnable)
    mainHandler.removeCallbacks(pausedTeardownRunnable)
    pausedTeardownScheduled = false
    synchronized(lock) {
      pendingState = null
    }
    stopForegroundCompat(removeNotification = true)
    try {
      notificationManager?.cancel(NOTIFICATION_ID)
    } catch (_: Throwable) {}
    try {
      mediaSession?.isActive = false
    } catch (_: Throwable) {}
    currentState = null
    currentArtworkKey = ""
    currentArtworkBitmap = null
    currentArtworkBitmapVersion = 0
    lastMetadataDigest = ""
    lastNotificationDigest = ""
    hasAppliedPlaybackState = false
    stopSelf()
  }

  companion object {
    private const val CHANNEL_ID = "hghubx_media_playback"
    private const val NOTIFICATION_ID = 10042
    private const val REQ_CONTENT = 2001
    private const val REQ_PREV = 2002
    private const val REQ_PLAY = 2003
    private const val REQ_NEXT = 2004
    private const val REQ_STOP = 2005
    private const val REQ_PAUSE = 2006
    private const val MAX_ARTWORK_BASE64_CHARS = 360_000
    private const val MAX_ARTWORK_BYTES = 256 * 1024
    private const val MAX_ARTWORK_DIM = 256
    private const val DEFAULT_SEEK_STEP_MS = 10_000L
    private const val FOREGROUND_DEMOTE_GRACE_MS = 4_000L
    private const val PAUSED_SESSION_TEARDOWN_MS = 10_000L
    private const val BACKGROUND_CONTROLS_MS = 120_000L
    private const val POSITION_DRIFT_THRESHOLD_MS = 1_500L
    private const val PAUSED_POSITION_DRIFT_THRESHOLD_MS = 500L
    private const val DEFAULT_CHANNEL_LABEL = "Playback Controls"
    private const val DEFAULT_PLAY_LABEL = "Play"
    private const val DEFAULT_PAUSE_LABEL = "Pause"
    private const val DEFAULT_NEXT_LABEL = "Next"
    private const val DEFAULT_PREV_LABEL = "Previous"

    private const val ACTION_SYNC = "com.hghubx.app.media.SYNC"
    private const val ACTION_PLAY = "com.hghubx.app.media.PLAY"
    private const val ACTION_PAUSE = "com.hghubx.app.media.PAUSE"
    private const val ACTION_TOGGLE = "com.hghubx.app.media.TOGGLE"
    private const val ACTION_NEXT = "com.hghubx.app.media.NEXT"
    private const val ACTION_PREV = "com.hghubx.app.media.PREV"
    private const val ACTION_STOP = "com.hghubx.app.media.STOP"
    private const val EXTRA_FOREGROUND_START = "com.hghubx.app.media.FOREGROUND_START"

    private val lock = Any()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val controlCharsRegex = Regex("[\\u0000-\\u001F]+")
    private var pendingState: MediaSessionState? = null
    private var pendingStateSeq = 0L
    private var activeService: WeakReference<MediaPlaybackService>? = null
    private var dispatcherToken: Any? = null
    private var actionDispatcher: ((String, Long?, Long?) -> Unit)? = null
    private val updateSeq = AtomicLong(0L)
    private val clearedUpTo = AtomicLong(0L)

    private val stateExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "hghubx-media-state").apply { isDaemon = true }
    }

    private val artworkExecutor = Executors.newSingleThreadExecutor { runnable ->
      Thread(runnable, "hghubx-media-art").apply { isDaemon = true }
    }

    fun setActionDispatcher(token: Any, dispatcher: (String, Long?, Long?) -> Unit) {
      synchronized(lock) {
        dispatcherToken = token
        actionDispatcher = dispatcher
      }
    }

    fun clearActionDispatcher(token: Any) {
      synchronized(lock) {
        if (dispatcherToken === token) {
          dispatcherToken = null
          actionDispatcher = null
        }
      }
    }

    private fun dispatchAction(action: String, positionMs: Long? = null, deltaMs: Long? = null) {
      val dispatcher = synchronized(lock) { actionDispatcher } ?: return
      mainHandler.post {
        try {
          dispatcher(action, positionMs, deltaMs)
        } catch (_: Throwable) {}
      }
    }

    private data class ParsedUpdate(
      val state: MediaSessionState,
      val forcePosition: Boolean,
    )

    private data class PositionOnlyResult(
      val isPositionOnly: Boolean,
      val update: ParsedUpdate?,
    )

    fun update(context: Context, payloadJson: String) {
      if (payloadJson.isEmpty() || payloadJson.length > MAX_ARTWORK_BASE64_CHARS + 4096) return
      val appCtx = context.applicationContext
      val seq = updateSeq.incrementAndGet()
      stateExecutor.execute {
        if (seq < clearedUpTo.get()) return@execute
        if (payloadJson.length <= 512 && payloadJson.contains("\"positionOnly\"")) {
          val result = tryApplyPositionOnly(payloadJson, seq)
          if (result.isPositionOnly) {
            val patched = result.update ?: return@execute
            mainHandler.post {
              if (seq < clearedUpTo.get()) return@post
              val running = synchronized(lock) { activeService?.get() }
              if (running != null && !running.destroyed) {
                running.applyState(
                  patched.state,
                  forceForeground = false,
                  forcePosition = patched.forcePosition,
                )
              }
            }
            return@execute
          }
        }
        val parsed = parseState(payloadJson) ?: return@execute
        val merged = synchronized(lock) {
          if (seq < clearedUpTo.get()) return@synchronized null
          val prev = pendingState
          val next = if (
            parsed.state.artworkBase64.isEmpty() &&
            parsed.state.artworkKey.isNotEmpty() &&
            prev != null &&
            prev.artworkKey == parsed.state.artworkKey &&
            prev.artworkBase64.isNotEmpty()
          ) {
            parsed.state.copy(artworkBase64 = prev.artworkBase64)
          } else {
            parsed.state
          }
          pendingState = next
          pendingStateSeq = seq
          next
        } ?: return@execute
        mainHandler.post {
          if (seq < clearedUpTo.get()) return@post
          val running = synchronized(lock) { activeService?.get() }
          if (running != null && !running.destroyed) {
            running.applyState(merged, forceForeground = false, forcePosition = parsed.forcePosition)
            return@post
          }
          // Only spin up the service once playback is actually playing; paused updates stay queued until active.
          if (!merged.playing) return@post
          val intent = Intent(appCtx, MediaPlaybackService::class.java).setAction(ACTION_SYNC)
          try {
            appCtx.startService(intent)
          } catch (_: IllegalStateException) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
              try {
                intent.putExtra(EXTRA_FOREGROUND_START, true)
                appCtx.startForegroundService(intent)
              } catch (e: IllegalStateException) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && Api31Guard.isStartNotAllowed(e)) {
                  // Background start blocked on Android 12+; degrade silently without crashing.
                }
              } catch (_: SecurityException) {
              } catch (_: Throwable) {}
            }
          } catch (_: SecurityException) {
          } catch (_: Throwable) {}
        }
      }
    }

    private fun tryApplyPositionOnly(rawJson: String, seq: Long): PositionOnlyResult {
      return try {
        val obj = JSONObject(rawJson)
        if (!obj.optBoolean("positionOnly", false)) {
          return PositionOnlyResult(isPositionOnly = false, update = null)
        }
        val durationMs = obj.optLong("durationMs", 0L).coerceAtLeast(0L)
        val rawPositionMs = obj.optLong("positionMs", 0L).coerceAtLeast(0L)
        val positionMs = if (durationMs > 0L) rawPositionMs.coerceAtMost(durationMs) else rawPositionMs
        val rateDouble = obj.optDouble("playbackRate", 1.0)
        val playbackRate = if (rateDouble.isFinite() && rateDouble > 0.0) {
          rateDouble.toFloat().coerceIn(0.25f, 4.0f)
        } else {
          1.0f
        }
        val playing = obj.optBoolean("playing", true)
        val forcePosition = obj.optBoolean("forcePosition", false)
        val merged = synchronized(lock) {
          if (seq < clearedUpTo.get()) {
            null
          } else {
            val prev = pendingState
            if (prev == null) {
              null
            } else {
              val next = prev.copy(
                playing = playing,
                positionMs = positionMs,
                durationMs = if (durationMs > 0L) durationMs else prev.durationMs,
                playbackRate = playbackRate,
              )
              pendingState = next
              pendingStateSeq = seq
              next
            }
          }
        }
        PositionOnlyResult(
          isPositionOnly = true,
          update = merged?.let { ParsedUpdate(it, forcePosition) },
        )
      } catch (_: Throwable) {
        PositionOnlyResult(isPositionOnly = false, update = null)
      }
    }

    fun clear(context: Context) {
      val appCtx = context.applicationContext
      val clearSeq = updateSeq.incrementAndGet()
      clearedUpTo.set(clearSeq)
      synchronized(lock) {
        pendingState = null
        pendingStateSeq = clearSeq
      }
      mainHandler.post {
        val superseded = synchronized(lock) { pendingState != null && pendingStateSeq > clearSeq }
        if (superseded) return@post
        val running = synchronized(lock) { activeService?.get() }
        if (running != null && !running.destroyed) {
          running.teardownAndStop()
          return@post
        }
        try {
          appCtx.stopService(Intent(appCtx, MediaPlaybackService::class.java))
        } catch (_: Throwable) {}
        try {
          val nm = appCtx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
          nm?.cancel(NOTIFICATION_ID)
        } catch (_: Throwable) {}
      }
    }

    private fun parseState(rawJson: String): ParsedUpdate? {
      if (rawJson.isEmpty() || rawJson.length > MAX_ARTWORK_BASE64_CHARS + 4096) return null
      return try {
        val obj = JSONObject(rawJson)
        if (obj.optBoolean("positionOnly", false)) return null
        val title = sanitize(obj.optString("title", ""), 200).ifEmpty { "HGhubX" }
        val artist = sanitize(obj.optString("artist", ""), 120)
        val album = sanitize(obj.optString("album", ""), 120)
        val playing = obj.optBoolean("playing", false)
        val durationMs = obj.optLong("durationMs", 0L).coerceAtLeast(0L)
        val rawPositionMs = obj.optLong("positionMs", 0L).coerceAtLeast(0L)
        val positionMs = if (durationMs > 0L) rawPositionMs.coerceAtMost(durationMs) else rawPositionMs
        val rateDouble = obj.optDouble("playbackRate", 1.0)
        val playbackRate = if (rateDouble.isFinite() && rateDouble > 0.0) {
          rateDouble.toFloat().coerceIn(0.25f, 4.0f)
        } else {
          1.0f
        }
        val canPrev = obj.optBoolean("canPrev", false)
        val canNext = obj.optBoolean("canNext", false)
        val backgroundPlay = obj.optBoolean("backgroundPlay", false)
        val forcePosition = obj.optBoolean("forcePosition", false)
        val artworkKey = sanitize(obj.optString("artworkKey", ""), 64)
        val rawArt = obj.optString("artworkBase64", "")
        val artworkBase64 = if (rawArt.length in 1..MAX_ARTWORK_BASE64_CHARS) rawArt else ""
        val labels = obj.optJSONObject("labels")
        val channelLabel = sanitize(labels?.optString("channel", "") ?: "", 64).ifEmpty { DEFAULT_CHANNEL_LABEL }
        val playLabel = sanitize(labels?.optString("play", "") ?: "", 32).ifEmpty { DEFAULT_PLAY_LABEL }
        val pauseLabel = sanitize(labels?.optString("pause", "") ?: "", 32).ifEmpty { DEFAULT_PAUSE_LABEL }
        val nextLabel = sanitize(labels?.optString("next", "") ?: "", 32).ifEmpty { DEFAULT_NEXT_LABEL }
        val prevLabel = sanitize(labels?.optString("prev", "") ?: "", 32).ifEmpty { DEFAULT_PREV_LABEL }
        ParsedUpdate(
          state = MediaSessionState(
            title = title,
            artist = artist,
            album = album,
            playing = playing,
            positionMs = positionMs,
            durationMs = durationMs,
            playbackRate = playbackRate,
            canPrev = canPrev,
            canNext = canNext,
            backgroundPlay = backgroundPlay,
            resumeAvailable = backgroundPlay && !playing && obj.optBoolean("resumeAvailable", false),
            artworkKey = artworkKey,
            artworkBase64 = artworkBase64,
            channelLabel = channelLabel,
            playLabel = playLabel,
            pauseLabel = pauseLabel,
            nextLabel = nextLabel,
            prevLabel = prevLabel,
          ),
          forcePosition = forcePosition,
        )
      } catch (_: Throwable) {
        null
      }
    }

    private fun sanitize(input: String, maxLen: Int): String {
      return input.replace(controlCharsRegex, " ").trim().take(maxLen)
    }

    private fun decodeBoundedArtwork(base64: String): Bitmap? {
      if (base64.isEmpty() || base64.length > MAX_ARTWORK_BASE64_CHARS) return null
      return try {
        val bytes = Base64.decode(base64, Base64.DEFAULT)
        if (bytes.isEmpty() || bytes.size > MAX_ARTWORK_BYTES) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val srcW = bounds.outWidth
        val srcH = bounds.outHeight
        if (srcW <= 0 || srcH <= 0) return null
        var sample = 1
        while (srcW / (sample * 2) >= MAX_ARTWORK_DIM || srcH / (sample * 2) >= MAX_ARTWORK_DIM) {
          sample *= 2
        }
        val opts = BitmapFactory.Options().apply {
          inSampleSize = sample
          inPreferredConfig = Bitmap.Config.RGB_565
        }
        val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return null
        if (decoded.width <= MAX_ARTWORK_DIM && decoded.height <= MAX_ARTWORK_DIM) {
          return decoded
        }
        val scale = MAX_ARTWORK_DIM.toFloat() / maxOf(decoded.width, decoded.height).toFloat()
        val dstW = (decoded.width * scale).toInt().coerceAtLeast(1)
        val dstH = (decoded.height * scale).toInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(decoded, dstW, dstH, true)
        if (scaled !== decoded) decoded.recycle()
        scaled
      } catch (_: Throwable) {
        null
      }
    }
  }
}
