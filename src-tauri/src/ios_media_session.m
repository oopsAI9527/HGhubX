#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <stdint.h>

typedef void (*HGMediaActionCallback)(const char *action);

typedef NS_ENUM(NSInteger, HGAudioMode) {
    HGAudioModeInactive = 0,
    HGAudioModeExclusivePlayback = 1,
};

static NSObject *gMediaLock = nil;
static NSObject *gAudioSessionOpLock = nil;
static dispatch_queue_t gAudioQueue = nil;
static HGMediaActionCallback gCallback = NULL;
static NSArray<id<NSObject>> *gObservers = nil;

static BOOL gSessionActive = NO;
static BOOL gPlaying = NO;
static BOOL gBackgroundPlay = NO;
static BOOL gMuted = NO;
static BOOL gBuffering = NO;
static BOOL gPipActive = NO;
static BOOL gInBackground = NO;
static BOOL gResignedInForeground = NO;
static BOOL gInterruptedWhilePlaying = NO;
static BOOL gHostMaySelfInterrupt = NO;
static BOOL gAwaitingAudioStart = NO;
static CFAbsoluteTime gAwaitingAudioStartUntil = 0;
static HGAudioMode gDesiredAudioMode = HGAudioModeInactive;
static BOOL gAudioNeedsReassert = NO;
static uint64_t gAudioModeEpoch = 0;
static HGAudioMode gAppliedAudioMode = HGAudioModeInactive;
static uint64_t gAppliedAudioEpoch = 0;
static BOOL gEverInterruptedOthers = NO;
static CFAbsoluteTime gLastPlayingAt = 0;
static CFAbsoluteTime gSuppressSelfInterruptionUntil = 0;
static uint64_t gBgTransitionGen = 0;
static uint64_t gPauseDeactivateGen = 0;
// UIBackgroundTaskInvalid is an extern const on iOS SDKs (not a C compile-time constant);
// initialize to 0 at file scope and set to UIBackgroundTaskInvalid in hg_ensure_initialized().
static UIBackgroundTaskIdentifier gBgTaskId = 0;

// Grace window (seconds) so if WKWebView pauses <video> during resign-active
// right before UIApplicationDidEnterBackgroundNotification, opt-in background
// audio still qualifies for a guarded resume (JS also checks explicit play intent).
static const CFTimeInterval kRecentPlayingWindowSec = 2.0;

// Grace window (seconds) to ignore transient foreground self-interruptions between
// Host AVAudioSession and WebKit.GPU during an active mute -> unmute transition or
// immediately after <video> starts rendering unmuted audio.
static const CFTimeInterval kUnmuteSelfInterruptionGraceSec = 0.6;

// Upper bound (seconds) to keep the foreground Host -> WebKit.GPU self-handoff guard
// armed while <video> is still buffering initial HLS/MP4 segments (readyState < 3)
// before WebKit.GPU activates its own AVAudioSession.
static const CFTimeInterval kAudioStartHandoffMaxSec = 15.0;

// Grace window before deactivating AVAudioSession on a background pause so brief
// background track-switch buffering does not churn CoreAudio, while genuine
// background pauses release the audio HAL and notify other apps. Foreground pauses
// keep exclusive Playback warm so resuming never triggers Ambient -> Playback
// self-interruption against WKWebView.GPUProcess.
static const int64_t kBgPauseDeactivateGraceMs = 4000;

// Short delay after entering background so WKWebView's own background auto-pause
// fires first before we ask JS to resume audio-only playback.
static const int64_t kBgResumeDelayMs = 150;

// Upper bound for the short background task keeping JS awake across the
// foreground-to-background audio handoff.
static const int64_t kBgTaskMaxDurationMs = 1500;

static void hg_ensure_initialized(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        gMediaLock = [[NSObject alloc] init];
        gAudioSessionOpLock = [[NSObject alloc] init];
        gAudioQueue = dispatch_queue_create("com.hghubx.ios.audio-session", DISPATCH_QUEUE_SERIAL);
        gBgTaskId = UIBackgroundTaskInvalid;
    });
}

// `action` must be a static C string literal ("play", "pause", "bg_resume").
static void hg_emit_action(const char *action) {
    if (action == NULL || gMediaLock == nil) {
        return;
    }
    HGMediaActionCallback cb = NULL;
    @synchronized(gMediaLock) {
        cb = gCallback;
    }
    if (cb == NULL) {
        return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        cb(action);
    });
}

static void hg_end_background_task(void) {
    if (gMediaLock == nil) {
        return;
    }
    UIBackgroundTaskIdentifier taskId = UIBackgroundTaskInvalid;
    @synchronized(gMediaLock) {
        taskId = gBgTaskId;
        gBgTaskId = UIBackgroundTaskInvalid;
    }
    if (taskId == UIBackgroundTaskInvalid) {
        return;
    }
    void (^finish)(void) = ^{
        @try {
            [[UIApplication sharedApplication] endBackgroundTask:taskId];
        } @catch (NSException *exception) {
            (void)exception;
        }
    };
    if ([NSThread isMainThread]) {
        finish();
    } else {
        dispatch_async(dispatch_get_main_queue(), finish);
    }
}

static void hg_park_ambient_category_locked(void) {
    @try {
        AVAudioSession *session = [AVAudioSession sharedInstance];
        if (session == nil) {
            return;
        }
        NSError *err = nil;
        // Ambient implicitly mixes with other apps (passing MixWithOthers yields OSStatus -50).
        BOOL catOk = [session setCategory:AVAudioSessionCategoryAmbient
                                     mode:AVAudioSessionModeDefault
                                  options:(AVAudioSessionCategoryOptions)0
                                    error:&err];
        if (!catOk) {
            err = nil;
            [session setCategory:AVAudioSessionCategoryAmbient error:&err];
        }
    } @catch (NSException *exception) {
        (void)exception;
    }
}

static void hg_activate_playback_session_locked(void) {
    @try {
        AVAudioSession *session = [AVAudioSession sharedInstance];
        if (session == nil) {
            return;
        }
        NSError *err = nil;
        // Exclusive playback category with Default mode (matching WebKit AudioSessionIOS)
        // so Control Center, Lockscreen, and Dynamic Island Now Playing claim this session
        // and background audio continues cleanly without forcing a MoviePlayback graph reset.
        BOOL catOk = [session setCategory:AVAudioSessionCategoryPlayback
                                     mode:AVAudioSessionModeDefault
                                  options:(AVAudioSessionCategoryOptions)0
                                    error:&err];
        if (!catOk) {
            err = nil;
            [session setCategory:AVAudioSessionCategoryPlayback error:&err];
        }
        err = nil;
        if ([session setActive:YES error:&err]) {
            gAppliedAudioMode = HGAudioModeExclusivePlayback;
            gEverInterruptedOthers = YES;
        }
    } @catch (NSException *exception) {
        (void)exception;
    }
}

static void hg_deactivate_audio_session_locked(void) {
    @try {
        AVAudioSession *session = [AVAudioSession sharedInstance];
        if (session == nil) {
            gAppliedAudioMode = HGAudioModeInactive;
            gEverInterruptedOthers = NO;
            return;
        }
        NSError *err = nil;
        AVAudioSessionSetActiveOptions opts = gEverInterruptedOthers
            ? AVAudioSessionSetActiveOptionNotifyOthersOnDeactivation
            : (AVAudioSessionSetActiveOptions)0;
        [session setActive:NO withOptions:opts error:&err];
        gAppliedAudioMode = HGAudioModeInactive;
        gEverInterruptedOthers = NO;
        // Passively park back to Ambient without activating so a future muted video
        // cannot trigger default SoloAmbient interruption before JS syncs.
        hg_park_ambient_category_locked();
    } @catch (NSException *exception) {
        (void)exception;
        gAppliedAudioMode = HGAudioModeInactive;
        gEverInterruptedOthers = NO;
    }
}

static void hg_apply_desired_audio_session(void) {
    if (gMediaLock == nil || gAudioSessionOpLock == nil) {
        return;
    }
    HGAudioMode wantMode = HGAudioModeInactive;
    BOOL needReassert = NO;
    uint64_t epoch = 0;
    @synchronized(gMediaLock) {
        wantMode = gDesiredAudioMode;
        needReassert = gAudioNeedsReassert;
        epoch = gAudioModeEpoch;
        gAudioNeedsReassert = NO;
    }
    @synchronized(gAudioSessionOpLock) {
        if (epoch < gAppliedAudioEpoch) {
            return;
        }
        if (wantMode == HGAudioModeExclusivePlayback) {
            if (gAppliedAudioMode != HGAudioModeExclusivePlayback || needReassert) {
                hg_activate_playback_session_locked();
            }
        } else if (gAppliedAudioMode != HGAudioModeInactive) {
            hg_deactivate_audio_session_locked();
        }
        gAppliedAudioEpoch = epoch;
    }
}

static void hg_schedule_audio_session_sync(void) {
    if (gAudioQueue == nil) {
        return;
    }
    dispatch_async(gAudioQueue, ^{
        hg_apply_desired_audio_session();
    });
}

static void hg_schedule_background_deactivation(void) {
    if (gAudioQueue == nil) {
        return;
    }
    __block UIBackgroundTaskIdentifier deactivateTask = UIBackgroundTaskInvalid;
    void (^endDeactivateTask)(void) = ^{
        UIBackgroundTaskIdentifier tid = deactivateTask;
        deactivateTask = UIBackgroundTaskInvalid;
        if (tid != UIBackgroundTaskInvalid) {
            @try {
                [[UIApplication sharedApplication] endBackgroundTask:tid];
            } @catch (NSException *exception) {
                (void)exception;
            }
        }
    };
    if ([NSThread isMainThread]) {
        @try {
            deactivateTask = [[UIApplication sharedApplication]
                beginBackgroundTaskWithName:@"hghubx.audio-deactivate"
                          expirationHandler:endDeactivateTask];
        } @catch (NSException *exception) {
            (void)exception;
        }
    }
    dispatch_async(gAudioQueue, ^{
        hg_apply_desired_audio_session();
        dispatch_async(dispatch_get_main_queue(), endDeactivateTask);
    });
}

static void hg_schedule_pause_deactivation(uint64_t gen, int64_t delayMs) {
    if (gAudioQueue == nil) {
        return;
    }
    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, delayMs * (int64_t)NSEC_PER_MSEC),
        gAudioQueue,
        ^{
            BOOL shouldApply = NO;
            @synchronized(gMediaLock) {
                if (gPauseDeactivateGen != gen || !gSessionActive || !gInBackground || gPlaying || gPipActive || gInterruptedWhilePlaying) {
                    return;
                }
                CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
                if (gSuppressSelfInterruptionUntil > 0 && now <= gSuppressSelfInterruptionUntil) {
                    return;
                }
                if (gDesiredAudioMode != HGAudioModeInactive) {
                    gDesiredAudioMode = HGAudioModeInactive;
                    gAudioNeedsReassert = NO;
                    gHostMaySelfInterrupt = NO;
                    gAwaitingAudioStart = NO;
                    gAwaitingAudioStartUntil = 0;
                    gAudioModeEpoch += 1;
                    shouldApply = YES;
                }
            }
            if (shouldApply) {
                hg_apply_desired_audio_session();
            }
        }
    );
}

static void hg_handle_interruption(NSNotification *note) {
    NSDictionary *info = note.userInfo;
    if (info == nil) {
        return;
    }
    NSNumber *typeNum = info[AVAudioSessionInterruptionTypeKey];
    if (![typeNum isKindOfClass:[NSNumber class]]) {
        return;
    }
    AVAudioSessionInterruptionType type =
        (AVAudioSessionInterruptionType)[typeNum unsignedIntegerValue];
    if (type == AVAudioSessionInterruptionTypeBegan) {
        BOOL shouldPause = NO;
        BOOL selfTransition = NO;
        uint64_t epoch = 0;
        @synchronized(gMediaLock) {
            CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
            BOOL foregroundActive = !gInBackground && !gResignedInForeground;
            BOOL withinGrace = (gSuppressSelfInterruptionUntil > 0 && now <= gSuppressSelfInterruptionUntil);
            BOOL awaitingStart = gAwaitingAudioStart
                && (gAwaitingAudioStartUntil == 0 || now <= gAwaitingAudioStartUntil);
            selfTransition = foregroundActive && (withinGrace || awaitingStart);
            if (selfTransition) {
                gHostMaySelfInterrupt = NO;
                if (awaitingStart) {
                    gAwaitingAudioStart = NO;
                    gAwaitingAudioStartUntil = 0;
                    CFAbsoluteTime tailGrace = now + kUnmuteSelfInterruptionGraceSec;
                    if (tailGrace > gSuppressSelfInterruptionUntil) {
                        gSuppressSelfInterruptionUntil = tailGrace;
                    }
                }
            } else {
                gHostMaySelfInterrupt = NO;
                gAwaitingAudioStart = NO;
                gAwaitingAudioStartUntil = 0;
                gSuppressSelfInterruptionUntil = 0;
                gBgTransitionGen += 1;
                gPauseDeactivateGen += 1;
                gDesiredAudioMode = HGAudioModeInactive;
                gAudioNeedsReassert = YES;
                gAudioModeEpoch += 1;
                epoch = gAudioModeEpoch;
                if (gSessionActive && gPlaying && !gMuted) {
                    gInterruptedWhilePlaying = YES;
                    gPlaying = NO;
                    shouldPause = YES;
                } else {
                    gInterruptedWhilePlaying = NO;
                }
            }
        }
        if (selfTransition) {
            return;
        }
        // iOS has already deactivated our AVAudioSession on interruption begin.
        // Reset our applied state asynchronously on gAudioQueue (never blocking UIKit
        // main thread on gAudioSessionOpLock) without calling setActive:NO so a subsequent
        // manual resume (or InterruptionTypeEnded without ShouldResume) re-activates Playback
        // cleanly and backgrounding while interrupted never emits spurious deactivation.
        if (gAudioQueue != nil) {
            dispatch_async(gAudioQueue, ^{
                @synchronized(gAudioSessionOpLock) {
                    if (gAppliedAudioEpoch < epoch) {
                        gAppliedAudioMode = HGAudioModeInactive;
                        gEverInterruptedOthers = NO;
                        gAppliedAudioEpoch = epoch;
                    }
                }
            });
        }
        hg_end_background_task();
        if (shouldPause) {
            hg_emit_action("pause");
        }
    } else if (type == AVAudioSessionInterruptionTypeEnded) {
        NSNumber *optNum = info[AVAudioSessionInterruptionOptionKey];
        AVAudioSessionInterruptionOptions opts =
            [optNum isKindOfClass:[NSNumber class]]
                ? (AVAudioSessionInterruptionOptions)[optNum unsignedIntegerValue]
                : 0;
        BOOL shouldResume = NO;
        @synchronized(gMediaLock) {
            if (gSessionActive && !gMuted && gInterruptedWhilePlaying
                && (opts & AVAudioSessionInterruptionOptionShouldResume) != 0) {
                CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
                shouldResume = YES;
                gPauseDeactivateGen += 1;
                gDesiredAudioMode = HGAudioModeExclusivePlayback;
                gAudioNeedsReassert = YES;
                gAudioModeEpoch += 1;
                if (!gInBackground) {
                    gSuppressSelfInterruptionUntil = now + kUnmuteSelfInterruptionGraceSec;
                    if (gBuffering) {
                        gHostMaySelfInterrupt = YES;
                        gAwaitingAudioStart = YES;
                        gAwaitingAudioStartUntil = now + kAudioStartHandoffMaxSec;
                    }
                }
            }
            gInterruptedWhilePlaying = NO;
        }
        if (shouldResume && gAudioQueue != nil) {
            dispatch_async(gAudioQueue, ^{
                hg_apply_desired_audio_session();
                hg_emit_action("play");
            });
        }
    }
}

static void hg_handle_route_change(NSNotification *note) {
    NSDictionary *info = note.userInfo;
    if (info == nil) {
        return;
    }
    NSNumber *reasonNum = info[AVAudioSessionRouteChangeReasonKey];
    if (![reasonNum isKindOfClass:[NSNumber class]]) {
        return;
    }
    AVAudioSessionRouteChangeReason reason =
        (AVAudioSessionRouteChangeReason)[reasonNum unsignedIntegerValue];
    if (reason == AVAudioSessionRouteChangeReasonOldDeviceUnavailable) {
        BOOL shouldPause = NO;
        @synchronized(gMediaLock) {
            gBgTransitionGen += 1;
            gInterruptedWhilePlaying = NO;
            if (gSessionActive && gPlaying && !gMuted) {
                gPlaying = NO;
                shouldPause = YES;
            }
        }
        hg_end_background_task();
        if (shouldPause) {
            hg_emit_action("pause");
        }
    }
}

static void hg_handle_media_services_reset(void) {
    BOOL shouldReactivate = NO;
    uint64_t epoch = 0;
    @synchronized(gMediaLock) {
        gHostMaySelfInterrupt = NO;
        gAwaitingAudioStart = NO;
        gAwaitingAudioStartUntil = 0;
        gSuppressSelfInterruptionUntil = 0;
        gPauseDeactivateGen += 1;
        gAudioModeEpoch += 1;
        epoch = gAudioModeEpoch;
        shouldReactivate = gSessionActive && !gMuted && gPlaying;
        if (shouldReactivate) {
            CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
            gDesiredAudioMode = HGAudioModeExclusivePlayback;
            gAudioNeedsReassert = YES;
            if (!gInBackground) {
                gSuppressSelfInterruptionUntil = now + kUnmuteSelfInterruptionGraceSec;
                if (gBuffering) {
                    gHostMaySelfInterrupt = YES;
                    gAwaitingAudioStart = YES;
                    gAwaitingAudioStartUntil = now + kAudioStartHandoffMaxSec;
                }
            }
        } else {
            gDesiredAudioMode = HGAudioModeInactive;
            gAudioNeedsReassert = NO;
        }
    }
    if (shouldReactivate) {
        hg_schedule_audio_session_sync();
    } else if (gAudioQueue != nil) {
        dispatch_async(gAudioQueue, ^{
            @synchronized(gAudioSessionOpLock) {
                if (gAppliedAudioEpoch < epoch) {
                    gAppliedAudioMode = HGAudioModeInactive;
                    gEverInterruptedOthers = NO;
                    gAppliedAudioEpoch = epoch;
                    hg_park_ambient_category_locked();
                }
            }
        });
    }
}

static void hg_handle_did_enter_background(void) {
    BOOL shouldKeepForPip = NO;
    BOOL shouldKeepBgAudio = NO;
    BOOL wasInterrupted = NO;
    uint64_t gen = 0;
    @synchronized(gMediaLock) {
        gInBackground = YES;
        gResignedInForeground = NO;
        gHostMaySelfInterrupt = NO;
        gAwaitingAudioStart = NO;
        gAwaitingAudioStartUntil = 0;
        gSuppressSelfInterruptionUntil = 0;
        gPauseDeactivateGen += 1;
        gAudioModeEpoch += 1;
        wasInterrupted = gInterruptedWhilePlaying;
        CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
        BOOL recentlyPlaying =
            gPlaying || (gLastPlayingAt > 0 && (now - gLastPlayingAt) <= kRecentPlayingWindowSec);
        shouldKeepForPip = gSessionActive && gPipActive && !gInterruptedWhilePlaying;
        shouldKeepBgAudio =
            gSessionActive && gBackgroundPlay && !gMuted && !gInterruptedWhilePlaying && recentlyPlaying;
        if (shouldKeepForPip || shouldKeepBgAudio) {
            gDesiredAudioMode = HGAudioModeExclusivePlayback;
            gAudioNeedsReassert = YES;
            if (shouldKeepBgAudio && !shouldKeepForPip) {
                gBgTransitionGen += 1;
                gen = gBgTransitionGen;
            }
        } else {
            gDesiredAudioMode = HGAudioModeInactive;
            gAudioNeedsReassert = NO;
        }
    }
    if (!shouldKeepForPip && !shouldKeepBgAudio) {
        hg_end_background_task();
        if (!wasInterrupted) {
            hg_schedule_background_deactivation();
        }
        return;
    }
    if (shouldKeepForPip) {
        // System PiP owns playback rendering and transport controls; reassert the active
        // Playback session without emitting bg_resume (so a user pause inside PiP sticks).
        hg_end_background_task();
        hg_schedule_audio_session_sync();
        return;
    }

    // Begin the short background task before scheduling AVAudioSession re-assertion
    // on gAudioQueue so UIKit main thread never blocks on CoreAudio XPC while iOS
    // keeps the process awake for the foreground-to-background audio handoff.
    hg_end_background_task();
    UIBackgroundTaskIdentifier taskId = UIBackgroundTaskInvalid;
    @try {
        taskId = [[UIApplication sharedApplication]
            beginBackgroundTaskWithName:@"hghubx.bg-audio-resume"
                      expirationHandler:^{
                          hg_end_background_task();
                      }];
    } @catch (NSException *exception) {
        (void)exception;
    }
    if (taskId != UIBackgroundTaskInvalid) {
        BOOL superseded = NO;
        @synchronized(gMediaLock) {
            if (gBgTransitionGen == gen) {
                gBgTaskId = taskId;
            } else {
                superseded = YES;
            }
        }
        if (superseded) {
            @try {
                [[UIApplication sharedApplication] endBackgroundTask:taskId];
            } @catch (NSException *exception) {
                (void)exception;
            }
        }
    }
    hg_schedule_audio_session_sync();

    // WKWebView frequently auto-pauses <video> upon backgrounding even with an active
    // AVAudioSession. Emit a single guarded "bg_resume" check; JS only resumes if
    // backgroundPlay is ON, document is hidden, and the user did NOT explicitly pause.
    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, kBgResumeDelayMs * (int64_t)NSEC_PER_MSEC),
        dispatch_get_main_queue(),
        ^{
            BOOL stillEligible = NO;
            @synchronized(gMediaLock) {
                stillEligible = (gBgTransitionGen == gen)
                    && gSessionActive
                    && gBackgroundPlay
                    && !gMuted
                    && !gInterruptedWhilePlaying;
            }
            if (stillEligible) {
                hg_emit_action("bg_resume");
            }
        }
    );

    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, kBgTaskMaxDurationMs * (int64_t)NSEC_PER_MSEC),
        dispatch_get_main_queue(),
        ^{
            BOOL sameGen = NO;
            @synchronized(gMediaLock) {
                sameGen = (gBgTransitionGen == gen);
            }
            if (sameGen) {
                hg_end_background_task();
            }
        }
    );
}

static void hg_handle_will_enter_foreground(void) {
    BOOL shouldEnsureActive = NO;
    @synchronized(gMediaLock) {
        gInBackground = NO;
        gBgTransitionGen += 1;
        gPauseDeactivateGen += 1;
        if (gSessionActive && gPlaying && !gMuted) {
            CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
            gDesiredAudioMode = HGAudioModeExclusivePlayback;
            gAudioNeedsReassert = YES;
            gAudioModeEpoch += 1;
            gSuppressSelfInterruptionUntil = now + kUnmuteSelfInterruptionGraceSec;
            if (gBuffering) {
                gHostMaySelfInterrupt = YES;
                gAwaitingAudioStart = YES;
                gAwaitingAudioStartUntil = now + kAudioStartHandoffMaxSec;
            }
            shouldEnsureActive = YES;
        }
    }
    hg_end_background_task();
    if (shouldEnsureActive) {
        hg_schedule_audio_session_sync();
    }
}

static void hg_handle_will_resign_active(void) {
    @synchronized(gMediaLock) {
        if (!gInBackground) {
            gResignedInForeground = YES;
        }
    }
}

static void hg_handle_did_become_active(void) {
    @synchronized(gMediaLock) {
        gInBackground = NO;
        gResignedInForeground = NO;
    }
}

void hghubx_ios_media_install_callback(HGMediaActionCallback cb) {
    hg_ensure_initialized();
    @synchronized(gMediaLock) {
        gCallback = cb;
    }

    static dispatch_once_t observerOnce;
    dispatch_once(&observerOnce, ^{
        // Passively park the default category at Ambient (without activating) so an
        // initial muted <video> never triggers iOS's default SoloAmbient interruption.
        if (gAudioQueue != nil) {
            dispatch_async(gAudioQueue, ^{
                BOOL stillIdle = NO;
                @synchronized(gMediaLock) {
                    stillIdle = !gSessionActive && (gDesiredAudioMode == HGAudioModeInactive);
                }
                if (!stillIdle) {
                    return;
                }
                @synchronized(gAudioSessionOpLock) {
                    if (gAppliedAudioMode == HGAudioModeInactive) {
                        hg_park_ambient_category_locked();
                    }
                }
            });
        }
        void (^syncInitialAppState)(void) = ^{
            UIApplicationState appState = [[UIApplication sharedApplication] applicationState];
            @synchronized(gMediaLock) {
                gInBackground = (appState == UIApplicationStateBackground);
                gResignedInForeground = (appState == UIApplicationStateInactive);
            }
        };
        if ([NSThread isMainThread]) {
            syncInitialAppState();
        } else {
            dispatch_async(dispatch_get_main_queue(), syncInitialAppState);
        }
        NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
        AVAudioSession *session = [AVAudioSession sharedInstance];
        id<NSObject> obsInterruption = [nc addObserverForName:AVAudioSessionInterruptionNotification
                                                       object:session
                                                        queue:nil
                                                   usingBlock:^(NSNotification *note) {
                                                       hg_handle_interruption(note);
                                                   }];
        id<NSObject> obsRoute = [nc addObserverForName:AVAudioSessionRouteChangeNotification
                                                object:session
                                                 queue:nil
                                            usingBlock:^(NSNotification *note) {
                                                hg_handle_route_change(note);
                                            }];
        id<NSObject> obsReset = [nc addObserverForName:AVAudioSessionMediaServicesWereResetNotification
                                                object:session
                                                 queue:nil
                                            usingBlock:^(NSNotification *note) {
                                                (void)note;
                                                hg_handle_media_services_reset();
                                            }];
        id<NSObject> obsDidBg = [nc addObserverForName:UIApplicationDidEnterBackgroundNotification
                                                object:nil
                                                 queue:nil
                                            usingBlock:^(NSNotification *note) {
                                                (void)note;
                                                hg_handle_did_enter_background();
                                            }];
        id<NSObject> obsWillFg = [nc addObserverForName:UIApplicationWillEnterForegroundNotification
                                                 object:nil
                                                  queue:nil
                                             usingBlock:^(NSNotification *note) {
                                                 (void)note;
                                                 hg_handle_will_enter_foreground();
                                             }];
        id<NSObject> obsWillResign = [nc addObserverForName:UIApplicationWillResignActiveNotification
                                                     object:nil
                                                      queue:nil
                                                 usingBlock:^(NSNotification *note) {
                                                     (void)note;
                                                     hg_handle_will_resign_active();
                                                 }];
        id<NSObject> obsDidActive = [nc addObserverForName:UIApplicationDidBecomeActiveNotification
                                                    object:nil
                                                     queue:nil
                                                usingBlock:^(NSNotification *note) {
                                                    (void)note;
                                                    hg_handle_did_become_active();
                                                }];
        gObservers = @[obsInterruption, obsRoute, obsReset, obsDidBg, obsWillFg, obsWillResign, obsDidActive];
    });
}

void hghubx_ios_media_sync(int playing, int background_play, int muted, int buffering, int pip_active) {
    hg_ensure_initialized();
    BOOL isPlaying = (playing != 0);
    BOOL isBg = (background_play != 0);
    BOOL isMuted = (muted != 0);
    BOOL isBuffering = (buffering != 0);
    BOOL isPip = (pip_active != 0);
    BOOL shouldSync = NO;
    BOOL shouldDeactivateInBg = NO;
    BOOL shouldEndBgTask = NO;
    uint64_t pauseDeactivateGen = 0;
    int64_t pauseDeactivateDelayMs = 0;

    @synchronized(gMediaLock) {
        BOOL wasMuted = gMuted;
        BOOL prevPip = gPipActive;
        HGAudioMode prevDesired = gDesiredAudioMode;
        CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
        gBackgroundPlay = isBg;
        gPlaying = isPlaying;
        gMuted = isMuted;
        gPipActive = isPip;
        gBuffering = (isPlaying && !isMuted && isBuffering);
        if (isPlaying) {
            gPauseDeactivateGen += 1;
            gSessionActive = YES;
            gInterruptedWhilePlaying = NO;
            gLastPlayingAt = now;
            if (isMuted && !isPip) {
                // Muted playback never calls setActive:YES on Ambient; if Host previously
                // claimed exclusive playback, deactivate and passively park at Ambient.
                gDesiredAudioMode = HGAudioModeInactive;
                gAudioNeedsReassert = NO;
                gHostMaySelfInterrupt = NO;
                gAwaitingAudioStart = NO;
                gAwaitingAudioStartUntil = 0;
                gSuppressSelfInterruptionUntil = 0;
            } else {
                BOOL activating = (wasMuted || prevDesired != HGAudioModeExclusivePlayback || gAudioNeedsReassert);
                gDesiredAudioMode = HGAudioModeExclusivePlayback;
                if (!gInBackground) {
                    if (activating) {
                        gSuppressSelfInterruptionUntil = now + kUnmuteSelfInterruptionGraceSec;
                        if (isBuffering && !isMuted) {
                            gHostMaySelfInterrupt = YES;
                            gAwaitingAudioStart = YES;
                            gAwaitingAudioStartUntil = now + kAudioStartHandoffMaxSec;
                        } else {
                            gHostMaySelfInterrupt = NO;
                            gAwaitingAudioStart = NO;
                            gAwaitingAudioStartUntil = 0;
                        }
                    } else if (gHostMaySelfInterrupt) {
                        if (isBuffering && !isMuted) {
                            gAwaitingAudioStart = YES;
                            gAwaitingAudioStartUntil = now + kAudioStartHandoffMaxSec;
                        } else {
                            // <video> reached HAVE_FUTURE_DATA / playing: narrow handoff guard
                            // to a short tail so late steady-state external interruptions still fire.
                            gHostMaySelfInterrupt = NO;
                            gAwaitingAudioStart = NO;
                            gAwaitingAudioStartUntil = 0;
                            CFAbsoluteTime tailGrace = now + kUnmuteSelfInterruptionGraceSec;
                            if (tailGrace > gSuppressSelfInterruptionUntil) {
                                gSuppressSelfInterruptionUntil = tailGrace;
                            }
                        }
                    }
                }
            }
            gAudioModeEpoch += 1;
            shouldSync = YES;
            shouldEndBgTask = (gBgTaskId != UIBackgroundTaskInvalid);
        } else if (isPip) {
            // Keep AVAudioSession exclusive and active while Picture-in-Picture is open
            // (even when temporarily paused or muted) so iOS does not force-close the PiP window.
            gPauseDeactivateGen += 1;
            gSessionActive = YES;
            gDesiredAudioMode = HGAudioModeExclusivePlayback;
            gAudioModeEpoch += 1;
            shouldSync = YES;
        } else if (prevPip && !isPip && gInBackground && !(isBg && isPlaying && !isMuted)) {
            gPauseDeactivateGen += 1;
            gDesiredAudioMode = HGAudioModeInactive;
            gAudioNeedsReassert = NO;
            gAudioModeEpoch += 1;
            gHostMaySelfInterrupt = NO;
            gAwaitingAudioStart = NO;
            gAwaitingAudioStartUntil = 0;
            gSuppressSelfInterruptionUntil = 0;
            shouldDeactivateInBg = YES;
        } else if (gSessionActive && isMuted && prevDesired == HGAudioModeExclusivePlayback) {
            gPauseDeactivateGen += 1;
            gDesiredAudioMode = HGAudioModeInactive;
            gAudioNeedsReassert = NO;
            gAudioModeEpoch += 1;
            gHostMaySelfInterrupt = NO;
            gAwaitingAudioStart = NO;
            gAwaitingAudioStartUntil = 0;
            gSuppressSelfInterruptionUntil = 0;
            shouldSync = YES;
        } else if (gSessionActive && !isMuted && prevDesired == HGAudioModeExclusivePlayback) {
            // While paused, stop awaiting audio start (preserving gHostMaySelfInterrupt in case
            // the user swipes to another buffering video before WebKit.GPU ever handed off).
            gAwaitingAudioStart = NO;
            gAwaitingAudioStartUntil = 0;
            // Only schedule delayed deactivation when paused in background (opt-in background
            // audio paused remotely/transiently). Foreground pauses keep exclusive Playback
            // warm until muted, backgrounded, or cleared.
            if (isBg && gInBackground) {
                gPauseDeactivateGen += 1;
                pauseDeactivateGen = gPauseDeactivateGen;
                pauseDeactivateDelayMs = kBgPauseDeactivateGraceMs;
            }
        }
        if (isPip && !prevPip && !gInBackground) {
            CFAbsoluteTime tailGrace = now + kUnmuteSelfInterruptionGraceSec;
            if (tailGrace > gSuppressSelfInterruptionUntil) {
                gSuppressSelfInterruptionUntil = tailGrace;
            }
        }
    }

    if (shouldEndBgTask) {
        hg_end_background_task();
    }
    if (pauseDeactivateDelayMs > 0) {
        hg_schedule_pause_deactivation(pauseDeactivateGen, pauseDeactivateDelayMs);
    }
    if (shouldDeactivateInBg) {
        if ([NSThread isMainThread]) {
            hg_schedule_background_deactivation();
        } else if (gAudioQueue != nil) {
            dispatch_sync(gAudioQueue, ^{
                hg_apply_desired_audio_session();
            });
        }
    } else if (shouldSync) {
        if ([NSThread isMainThread]) {
            hg_schedule_audio_session_sync();
        } else if (gAudioQueue != nil) {
            dispatch_sync(gAudioQueue, ^{
                hg_apply_desired_audio_session();
            });
        }
    }
}

void hghubx_ios_media_clear(void) {
    hg_ensure_initialized();
    @synchronized(gMediaLock) {
        gSessionActive = NO;
        gPlaying = NO;
        gBackgroundPlay = NO;
        gMuted = NO;
        gBuffering = NO;
        gPipActive = NO;
        gInterruptedWhilePlaying = NO;
        gHostMaySelfInterrupt = NO;
        gAwaitingAudioStart = NO;
        gAwaitingAudioStartUntil = 0;
        gLastPlayingAt = 0;
        gSuppressSelfInterruptionUntil = 0;
        gBgTransitionGen += 1;
        gPauseDeactivateGen += 1;
        gDesiredAudioMode = HGAudioModeInactive;
        gAudioNeedsReassert = NO;
        gAudioModeEpoch += 1;
    }
    hg_end_background_task();
    hg_schedule_audio_session_sync();
}
