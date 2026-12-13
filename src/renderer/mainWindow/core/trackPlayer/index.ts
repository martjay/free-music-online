/**
 * TrackPlayer — 编排层（单例，唯一对外 API）
 *
 * 协调 AudioController、PlayQueue、LyricManager 三大子模块，
 * 通过 jotai atoms 驱动 UI，通过 AppSync 同步状态到辅助窗口和 Tauri bridge。
 */
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import type { IAppState } from '@appTypes/infra/appSync';
import { PlayerState, RepeatMode, QUALITY_KEYS } from '@common/constant';
import { compositeKey, isSameMedia, isSameSong, isUnwantedVariant } from '@common/mediaKey';
import musicItemToSlim from '@common/musicItemToSlim';
import delay from '@common/delay';
import throttle from '@common/throttle';
import {
    isRadioBrowserMedia,
    isSafeRadioRemoteUrl,
    type IRadioBrowserMusicItem,
} from '@common/radioBrowser';
import musicSheet from '@infra/musicSheet/renderer';
import pluginManager from '@infra/pluginManager/renderer';
import { catalogSourceOf } from '@common/musicCatalog';
import { pluginPlatformLabel, shortPlatformName } from '@infra/pluginManager/common/pluginIdentity';
import {
    getPluginPlaybackLatency,
    getPluginPlaybackThroughput,
    getProvenPlaybackPlugins,
    playbackSourceRank,
    rememberPlaybackThroughput,
    rememberProvenPlaybackPlugin,
} from '@infra/pluginManager/common/playbackLatency';
import appConfig from '@infra/appConfig/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import neteaseAccount from '@infra/neteaseAccount/renderer';
import { addToRecentlyPlayed } from '../recentlyPlayed';
import appSync from '@infra/appSync/renderer/main';
import { syncKV } from '@renderer/common/kvStore';
import { tauriEmit, tauriInvoke, tauriListen } from '@infra/tauriBridge/ipc';
import { REPEAT_MODE_MAP } from '@renderer/common/repeatModeMap';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import i18n from '@infra/i18n/renderer';
import { isDisliked, parseDislikeRules } from '@common/dislikeRules';
import LyricParser from '@common/lyricParser';
import { type IAudioController, createAudioController } from './audioController';
import { bindMediaSessionHandlers } from './mediaSession';
import PlayQueue from './playQueue';
import LyricManager from './lyricManager';
import { bindSleepTimer } from './sleepTimer';
import type { IPlayOptions, IResolvedMediaSource } from './types';

interface IAlternativeSourceHit {
    result: IPlugin.IMediaSourceResult;
    musicItem: IMusic.IMusicItem;
}
import {
    store,
    currentMusicAtom,
    playerStateAtom,
    repeatModeAtom,
    progressAtom,
    volumeAtom,
    speedAtom,
    qualityAtom,
    currentLyricAtom,
    playbackSourceAtom,
    type IPlaybackSourceInfo,
} from './store';

// ─── AppSync 桥接 ───

/**
 * 订阅 store → appSync 桥接。
 * 注意：这些 subscriptions 故意不清理——主窗口生命周期 === 应用生命周期，
 * store.sub 返回的 unsub 函数不需要调用。
 */
function publishTrayPlayer(): void {
    const music = store.get(currentMusicAtom);
    const title = music?.title ? [music.title, music.artist].filter(Boolean).join(' · ') : '';
    void tauriEmit('tray-player-state', {
        state: store.get(playerStateAtom),
        title,
    });
}

function setupAppSyncBridge(): void {
    // 计算当前歌曲是否已收藏
    const getIsFavorite = () => {
        const music = store.get(currentMusicAtom);
        if (!music) return false;
        return isRadioBrowserMedia(music)
            ? musicSheet.isRadioFavorite(music)
            : musicSheet.isFavoriteMusic(music);
    };

    const getDownloadStatus = (): IAppState['downloadStatus'] => {
        const music = store.get(currentMusicAtom);
        if (!music || isRadioBrowserMedia(music)) return null;
        const active = downloadManager.getActiveTaskStatus(
            compositeKey(music.platform, String(music.id)),
        );
        if (active) return active;
        return downloadManager.isDownloaded(music) ? 'completed' : null;
    };

    const pushDownloadStatus = () => {
        appSync.syncAppState({ downloadStatus: getDownloadStatus() });
    };
    downloadManager.subscribeActiveTaskChange(pushDownloadStatus);
    downloadManager.subscribeDownloadChange(pushDownloadStatus);

    store.sub(currentMusicAtom, () => {
        appSync.syncAppState({
            musicItem: store.get(currentMusicAtom),
            isFavorite: getIsFavorite(),
            downloadStatus: getDownloadStatus(),
        });
    });
    store.sub(playerStateAtom, () => {
        const playerState = store.get(playerStateAtom);
        appSync.syncAppState({ playerState });
        publishTrayPlayer();
    });
    store.sub(currentMusicAtom, () => {
        publishTrayPlayer();
    });
    store.sub(repeatModeAtom, () => {
        appSync.syncAppState({ repeatMode: store.get(repeatModeAtom) });
    });
    // 歌词行变化时只推送当前行；全量歌词仅在 parser 引用变化（切歌/刷新/清空）时推送一次
    let lastLyricParser: LyricParser | null | undefined;
    store.sub(currentLyricAtom, () => {
        const lyric = store.get(currentLyricAtom);
        const parser = lyric?.parser ?? null;
        const patch: Partial<IAppState> = {
            currentLrc: lyric?.currentLrc ?? null,
        };
        if (parser !== lastLyricParser) {
            lastLyricParser = parser;
            patch.fullLyric = parser ? parser.getLyricItems() : null;
        }
        appSync.syncAppState(patch);
    });

    // 收藏状态变化时同步
    musicSheet.subscribeFavoriteChange(() => {
        appSync.syncAppState({ isFavorite: getIsFavorite() });
    });
    musicSheet.subscribeRadioFavoriteChange(() => {
        appSync.syncAppState({ isFavorite: getIsFavorite() });
    });

    // 进度同步节流 1s——辅助窗口不需要实时精度
    const throttledProgressSync = throttle(
        (progress: { currentTime: number; duration: number }) => {
            appSync.syncAppState({ progress });
        },
        1000,
    );
    store.sub(progressAtom, () => {
        throttledProgressSync(store.get(progressAtom));
    });

    // 获取当前完整状态快照
    const getCurrentState = (): Partial<IAppState> => ({
        musicItem: store.get(currentMusicAtom),
        playerState: store.get(playerStateAtom),
        repeatMode: store.get(repeatModeAtom),
        progress: store.get(progressAtom),
        currentLrc: store.get(currentLyricAtom)?.currentLrc ?? null,
        fullLyric: store.get(currentLyricAtom)?.parser?.getLyricItems() ?? null,
        isFavorite: getIsFavorite(),
        downloadStatus: getDownloadStatus(),
    });

    // 初始同步：store.sub 仅监听后续变化，此处补推一次当前状态
    appSync.syncAppState(getCurrentState());

    // 辅助窗口新订阅时（或启动早于本函数执行），由 provider 定向补发全量快照
    appSync.setSnapshotProvider(getCurrentState);
}

// ─── TrackPlayer ───

class TrackPlayer {
    private audioController: IAudioController;
    private playQueue: PlayQueue;
    private lyricManager: LyricManager;
    private readyPromise: Promise<void>;
    private markReady: () => void;

    constructor() {
        this.audioController = createAudioController('web-audio');
        this.playQueue = new PlayQueue();
        this.lyricManager = new LyricManager();
        let resolveReady = () => {};
        this.readyPromise = new Promise<void>((resolve) => {
            resolveReady = resolve;
        });
        this.markReady = () => resolveReady();
        this.bindAudioEvents();
        bindSleepTimer(() => this.pause());
        this.bindOpenApi();
        this.watchStalledPlayback();
        this.bindAppSyncCommands();
        this.bindMediaSession();
        this.bindTaskbarToolbar();
        setupAppSyncBridge();
        this.audioController.setVolume(store.get(volumeAtom));
        this.audioController.setSpeed(store.get(speedAtom));
        // 队列和上次的歌不等插件。插件卡住时也不能把音量、模式和列表留在默认值。
        void this.playQueue.setup().then(() => {
            if (store.get(repeatModeAtom) === RepeatMode.Shuffle) {
                this.playQueue.enterShuffleIfUntouched();
            }
        });
        this.rememberSessionOnLeave();
        this.markReady();
    }

    // 进度持久化节流
    private lastProgressWriteTime = 0;
    private readonly PROGRESS_WRITE_INTERVAL = 10_000; // 10s

    // 连续播放错误计数
    private consecutiveErrors = 0;
    private readonly MAX_CONSECUTIVE_ERRORS = 3;
    private sourceRetryMusicKey = '';
    private sourceRetryTriedHashes = new Set<string>();
    /** 最近播放失败的音源，短时间内切歌不再等待它。 */
    private sourceUnhealthyUntil = new Map<string, number>();
    private sourceFailureAnnounced = new Set<string>();
    /** 同一对来源名称只提示一次，避免每切一首歌都弹。 */
    private announcedFallbackLabels = new Set<string>();
    private provenPlaybackHashes = new Set(getProvenPlaybackPlugins());
    private playbackAttempt = 0;
    /** 用户点过播放。恢复阶段的失效地址不要自己换源出声。 */
    private userAskedToPlay = false;
    private activeSourceKey = '';
    private activeSourceHash = '';
    private activeSourceUrl = '';
    private activePlaybackItem: IMusic.IMusicItem | null = null;
    private throughputNoted = false;
    private throughputPending = false;
    private throughputTriedAt = 0;
    private pendingAlternative: Promise<IAlternativeSourceHit | null> | null = null;
    /** 这一首里已经确认是短试听的平台，换源时跳过，不影响后面的歌。 */
    private previewSkipHashes = new Set<string>();
    private ignorePlayErrorUntil = 0;
    private handlingPlayError = false;
    private switchingSource = false;
    private lastProgressAt = 0;
    private lastProgressTime = 0;
    private stallRetryNotBefore = 0;
    private stallArmedAt = 0;
    private lastBufferedEnd = 0;
    private bufferFrozenAt = 0;
    /** 这一次卡顿里已经重拉过几次原地址。播起来就清零。 */
    private stallReloads = 0;
    /** 缓冲追不上时进度会停几秒。4 秒就换源会把这次停顿拉长，死链才换。 */
    private static readonly STALL_SWITCH_MS = 15_000;
    /** 连接一直在加载、缓冲却连续这么久不增长，就当成死流，趁缓冲还没播完重拉。 */
    private static readonly BUFFER_STALL_RELOAD_MS = 4_000;
    /** 两次重拉之间至少隔这么久，同一个地址不会被连着拆掉。 */
    private static readonly STALL_RELOAD_RETRY_MS = 2_000;
    /** 缓冲领先不到这么多秒才重拉。领先很多说明暂时不缺数据。 */
    private static readonly BUFFER_RELOAD_LEAD = 20;
    /** 同一段卡顿最多重拉几次，还不通就交给换源。 */
    private static readonly MAX_STALL_RELOADS = 3;
    private static readonly SOURCE_UNHEALTHY_MS = 8 * 60 * 1000;
    private static readonly SOURCE_RESOLVE_TIMEOUT_MS = 5000;
    /** 官方账号查询失败后还要等插件取会员曲地址，不能和换源搜索共用 5 秒。 */
    private static readonly DIRECT_SOURCE_TIMEOUT_MS = 12000;
    private static readonly PLAYBACK_START_TIMEOUT_MS = 12_000;
    private wakeLock: WakeLockSentinel | null = null;

    // ─── 启动恢复 ───

    async setup(): Promise<void> {
        try {
            await this.restorePlayerState();
        } finally {
            this.startOpenApi();
            this.markReady();
        }
    }

    private async restorePlayerState(): Promise<void> {
        // 2. 恢复持久化状态（localStorage 同步读取，首帧可用）
        const volume = syncKV.get('player.volume') ?? 1;
        const speed = syncKV.get('player.speed') ?? 1;
        const repeatMode = syncKV.get('player.repeatMode') ?? RepeatMode.Queue;
        const savedMusic = syncKV.get('player.currentMusic');
        const savedProgress = syncKV.get('player.currentProgress') ?? 0;
        const validQuality = this.configuredQuality();

        store.set(volumeAtom, volume);
        store.set(speedAtom, speed);
        store.set(repeatModeAtom, repeatMode);
        store.set(qualityAtom, validQuality);
        syncKV.set('player.currentQuality', validQuality);

        this.audioController.setVolume(volume);
        this.audioController.setSpeed(speed);

        // 3. 恢复播放队列放到后台。用户已经点了播放时，不能等数据库，也不能被旧队列盖掉。
        void this.playQueue
            .setup()
            .then(() => {
                if (repeatMode === RepeatMode.Shuffle) this.playQueue.enterShuffleIfUntouched();
            })
            .catch(() => {});

        // 4. 先记下上次的歌曲。用户已经点了播放就不要再用上次的歌盖住。
        if (this.playbackAttempt === 0) {
            if (savedMusic && !isRadioBrowserMedia(savedMusic)) {
                store.set(currentMusicAtom, musicItemToSlim(savedMusic));
                void this.restoreSavedTrack(savedMusic, savedProgress, speed);
            } else if (savedMusic && isRadioBrowserMedia(savedMusic)) {
                syncKV.remove('player.currentMusic');
                store.set(currentMusicAtom, null);
            }
        }

        // 5. 命令、媒体键和窗口同步已在构造时接上。

        // 6. 离开页面前再记一次进度。音量、模式和列表在变更时已经落盘。

        // 7. 恢复音频输出设备
        const device = appConfig.getConfigByKey('playMusic.audioOutputDevice');
        if (device?.deviceId) {
            this.audioController.setSinkId(device.deviceId).catch(() => {});
        }

        // 8. 监听配置变化
        appConfig.onConfigUpdated((patch) => {
            if ('playMusic.audioOutputDevice' in patch) {
                this.audioController
                    .setSinkId(patch['playMusic.audioOutputDevice']?.deviceId ?? '')
                    .catch(() => {});
            }
        });

        // 9. 监听音频输出设备断开
        navigator.mediaDevices.addEventListener('devicechange', async () => {
            try {
                const savedDevice = appConfig.getConfigByKey('playMusic.audioOutputDevice');
                if (!savedDevice?.deviceId || savedDevice.deviceId === 'default') return;

                await delay(100);
                const devices = await navigator.mediaDevices.enumerateDevices();
                const stillExists = devices.some(
                    (d) => d.kind === 'audiooutput' && d.deviceId === savedDevice.deviceId,
                );

                if (!stillExists) {
                    this.audioController.setSinkId('').catch(() => {});

                    const behavior =
                        appConfig.getConfigByKey('playMusic.whenDeviceRemoved') ?? 'play';
                    if (behavior === 'pause') {
                        this.pause();
                    }
                }
            } catch {
                /* enumerateDevices 失败时静默忽略 */
            }
        });
    }

    /** 设置里的默认音质才是播放器的选择，不沿用上一首实际降级后的音质。 */
    private configuredQuality(): IMusic.IQualityKey {
        const configured = appConfig.getConfigByKey('playMusic.defaultQuality');
        return configured && QUALITY_KEYS.includes(configured) ? configured : 'standard';
    }

    /** 关闭时返回 null。缺省 2 分钟，短于此时长就换源。 */
    private shortPreviewLimitSec(): number | null {
        if (appConfig.getConfigByKey('playMusic.rejectShortPreview') === false) return null;
        const raw = appConfig.getConfigByKey('playMusic.shortPreviewLimitSec');
        const seconds = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : 120;
        return Math.min(30 * 60, Math.max(1, seconds));
    }

    /**
     * 出声前读真实时长。短于设定值就换平台，直到找到更长的版本或没有其他源。
     * 时长一时读不到就先用当前源，避免每首歌都多等一轮。
     */
    private async prepareAudibleSource(
        result: IPlugin.IMediaSourceResult,
        playbackItem: IMusic.IMusicItem,
        original: IMusic.IMusicItem,
        target: IMedia.IMediaBase,
        attempt: number,
        isLive: boolean,
        allowSwitch: boolean,
    ): Promise<{
        result: IPlugin.IMediaSourceResult;
        playbackItem: IMusic.IMusicItem;
        switched: boolean;
    } | null> {
        let currentResult = result;
        let currentItem = playbackItem;
        let switched = false;

        for (let hop = 0; hop < 4; hop++) {
            if (!this.isCurrentMusic(target) || attempt !== this.playbackAttempt) return null;
            this.audioController.setTrackSource(currentResult, currentItem);

            if (!allowSwitch || isLive) break;
            const limit = this.shortPreviewLimitSec();

            const duration = await this.audioController.waitForDuration(1000);
            if (!this.isCurrentMusic(target) || attempt !== this.playbackAttempt) return null;
            const expected = this.durationSeconds(original.duration);
            const matchesKnownLength =
                expected != null && duration != null && Math.abs(duration - expected) <= 15;
            // 榜单里本来就不到两分钟的歌，不能因为「短于试听上限」被当成试听丢掉。
            const tooShort =
                limit !== null && duration !== null && duration <= limit && !matchesKnownLength;
            const tooLong =
                duration !== null && this.durationFarLonger(original.duration, duration);
            if (duration === null || (!tooShort && !tooLong)) break;

            const identity = this.sourceIdentity(currentItem);
            if (identity.hash) this.previewSkipHashes.add(identity.hash);
            this.audioController.prepareTrack(target as IMusicItemSlim);

            const alt = await this.findAlternativeSource(original, attempt);
            if (!alt || attempt !== this.playbackAttempt || !this.isCurrentMusic(target)) {
                this.audioController.setTrackSource(currentResult, currentItem);
                break;
            }
            currentResult = alt.result;
            currentItem = alt.musicItem;
            switched = true;
        }

        if (!this.isCurrentMusic(target) || attempt !== this.playbackAttempt) return null;
        return { result: currentResult, playbackItem: currentItem, switched };
    }

    private async restoreSavedTrack(
        savedMusic: IMusic.IMusicItem,
        savedProgress: number,
        speed: number,
    ): Promise<void> {
        const attempt = this.playbackAttempt;
        try {
            const fullItem = await musicSheet.getRawMusicItem(savedMusic.platform, savedMusic.id);
            const musicItem = fullItem ?? (savedMusic as IMusic.IMusicItem);
            if (!musicItem.artwork && savedMusic.artwork) musicItem.artwork = savedMusic.artwork;
            if (!this.isCurrentMusic(savedMusic) || attempt !== this.playbackAttempt) return;
            if (musicItem.artwork) this.setCurrentMusic(musicItem, false);
            this.lyricManager.fetchLyric(musicItem);

            const quality = this.configuredQuality();
            const localSource = await this.tryLocalSource(musicItem);
            const result = localSource ?? (await this.resolveMediaSource(musicItem, quality));
            if (
                !result?.url ||
                !this.isCurrentMusic(savedMusic) ||
                attempt !== this.playbackAttempt
            ) {
                return;
            }

            const prepared = await this.prepareAudibleSource(
                result,
                musicItem,
                musicItem,
                savedMusic,
                attempt,
                false,
                !localSource,
            );
            if (!prepared || !this.isCurrentMusic(savedMusic)) return;

            this.audioController.setSpeed(speed);
            this.rememberActiveSource(prepared.playbackItem, prepared.result.url);
            this.markPlaybackSource(
                prepared.playbackItem.platform,
                prepared.switched ? musicItem.platform : undefined,
                false,
            );
            this.audioController.seekTo(savedProgress);
            if (appConfig.getConfigByKey('playMusic.startupAutoPlay') === true) {
                this.audioController.play();
            }
        } catch {
            // 恢复失败不阻塞播放
        }
    }

    // ─── 播放控制 ───

    /** 播放指定位置 */
    async playIndex(
        index: number,
        options: IPlayOptions = { restartOnSameMedia: true },
    ): Promise<void> {
        if (this.playQueue.isEmpty) return;

        const queue = this.playQueue.queue;
        index = ((index % queue.length) + queue.length) % queue.length;
        const dislike = parseDislikeRules(appConfig.getConfigByKey('playMusic.dislikeRules'));
        let skipped = 0;
        while (skipped < queue.length && isDisliked(queue[index], dislike)) {
            index = (index + 1) % queue.length;
            skipped += 1;
        }
        if (skipped === queue.length) {
            this.pause();
            return;
        }

        const targetSlim = queue[index];

        // 相同歌曲处理
        if (this.playQueue.getCurrentIndex() === index && this.isCurrentMusic(targetSlim)) {
            if (this.audioController.hasSource) {
                if (options.restartOnSameMedia && !isRadioBrowserMedia(targetSlim)) {
                    this.audioController.seekTo(0);
                }
                this.audioController.play();
                return;
            }
        }

        // 切歌
        this.playQueue.setCurrentIndex(index);
        store.set(currentMusicAtom, targetSlim);
        store.set(playerStateAtom, PlayerState.Buffering);
        this.audioController.prepareTrack(targetSlim);
        this.resetProgress();

        try {
            await pluginManager.whenReady();
            if (!this.isCurrentMusic(targetSlim)) return;

            // 从 SQLite 获取完整数据；搜索结果刚入队时持久化可能尚未完成，回退到队列内存缓存。
            // 刚点的歌以队列里的完整数据为准。库里可能还没写完，或者只剩精简字段，插件取词会失败。
            const memoryItem = this.playQueue.getRawItem(targetSlim);
            const fullItem =
                memoryItem ??
                (await musicSheet.getRawMusicItem(targetSlim.platform, targetSlim.id));
            const musicItem: IMusic.IMusicItem = fullItem ?? (targetSlim as IMusic.IMusicItem);

            const isLive = isRadioBrowserMedia(musicItem);
            const lyricTask = isLive ? Promise.resolve() : this.lyricManager.fetchLyric(musicItem);
            const attempt = ++this.playbackAttempt;
            this.pendingAlternative = null;
            this.previewSkipHashes = new Set();
            this.sourceRetryTriedHashes = new Set();
            this.lastProgressAt = Date.now();
            this.lastProgressTime = 0;
            this.consecutiveErrors = 0;

            // 电台使用受控直连源，普通歌曲优先使用已下载的本地文件。
            const quality = this.configuredQuality();
            store.set(qualityAtom, quality);
            const localSource = isLive ? null : await this.tryLocalSource(musicItem);
            if (!this.isCurrentMusic(targetSlim) || attempt !== this.playbackAttempt) return;

            let result = localSource;
            let playbackItem = musicItem;
            let fallbackFrom: string | undefined;
            let notifyFallback = false;
            if (!result && !isLive) {
                const preferredPlugin = this.configuredPlaybackPlugin();
                if (preferredPlugin) {
                    store.set(playbackSourceAtom, {
                        platform: pluginPlatformLabel(preferredPlugin),
                        pluginHash: preferredPlugin.hash,
                        fallback: false,
                    });
                }
                const resolved = await this.resolvePlayableSource(musicItem, quality, attempt);
                if (!this.isCurrentMusic(targetSlim) || attempt !== this.playbackAttempt) return;
                if (resolved) {
                    result = resolved.result;
                    playbackItem = resolved.musicItem;
                    fallbackFrom = resolved.fallbackFrom;
                    notifyFallback = resolved.notify;
                }
            } else if (!result) {
                result = await this.resolveMediaSource(musicItem, quality);
                if (!this.isCurrentMusic(targetSlim) || attempt !== this.playbackAttempt) return;
            }

            if (!result?.url) throw new Error('No media source');

            // 直播固定 1× 播放，但不覆盖用户保存的歌曲倍速。
            this.audioController.setSpeed(isLive ? 1 : store.get(speedAtom));
            const prepared = await this.prepareAudibleSource(
                result,
                playbackItem,
                musicItem,
                targetSlim,
                attempt,
                isLive,
                !localSource,
            );
            if (!prepared) return;
            result = prepared.result;
            playbackItem = prepared.playbackItem;
            if (prepared.switched) {
                fallbackFrom = musicItem.platform;
                notifyFallback = this.consumeFallbackNotice(this.sourceIdentity(musicItem).key);
            }
            if (!isLive) syncKV.set('player.currentQuality', quality);
            this.rememberActiveSource(playbackItem, result.url);
            this.markPlaybackSource(playbackItem.platform, fallbackFrom, notifyFallback);
            this.audioController.play();
            if (!isLive) this.armPlaybackStartWatch(targetSlim, attempt);
            this.consecutiveErrors = 0;

            this.setCurrentMusic(musicItem, false);
            if (!isLive) {
                void lyricTask.then(() => {
                    if (
                        this.lyricManager.hasLyric() ||
                        !prepared.switched ||
                        !this.isCurrentMusic(targetSlim) ||
                        (playbackItem.platform === musicItem.platform &&
                            String(playbackItem.id) === String(musicItem.id))
                    ) {
                        return;
                    }
                    return this.lyricManager.fetchLyric(playbackItem);
                });
            }

            if (!isLive) {
                // 记录到最近播放（异步，不阻塞播放）
                addToRecentlyPlayed(musicItem).catch(() => {});

                // 异步丰富元数据（锦上添花，失败不影响播放）
                pluginManager
                    .callPluginMethod({
                        platform: musicItem.platform,
                        method: 'getMusicInfo',
                        args: [musicItem],
                    })
                    .then((info) => {
                        if (info && typeof info === 'object' && this.isCurrentMusic(targetSlim)) {
                            const enriched = {
                                ...musicItem,
                                ...info,
                                platform: musicItem.platform,
                                id: musicItem.id,
                            };
                            this.setCurrentMusic(enriched, false);
                        }
                    })
                    .catch(() => {});
            }
        } catch (e) {
            // 旧曲目的异步请求晚于新曲目失败时，不得重置后来已经开始的播放。
            if (!this.isCurrentMusic(targetSlim)) return;
            this.audioController.reset();
            await this.handlePlayError(targetSlim, e);
        }
    }

    /** 播放单首歌曲（如不在队列则追加到队尾） */
    async playMusic(item: IMusic.IMusicItem): Promise<void> {
        const queueIndex = this.playQueue.findIndex(item);
        if (queueIndex !== -1) {
            await this.playIndex(queueIndex);
        } else {
            this.playQueue.append([item]);
            await this.playIndex(this.playQueue.queue.length - 1);
        }
    }

    /** @deprecated 电台已完全独立于音乐播放器，保留方法签名避免外部异常 */
    async tuneRadio(_station: IRadioBrowserMusicItem): Promise<void> {
        // no-op: radio is isolated in radioAudioPlayer
    }

    /**
     * 替换队列并播放。统一接口，不区分本地/远程歌单。
     * @param list       歌曲列表（IMusicItem 或 IMusicItemSlim）
     * @param options.startItem    起始播放歌曲
     * @param options.fromSheetId  可选性能优化提示：若来自某本地歌单，Rust 侧用 INSERT...SELECT
     */
    async playMusicWithReplaceQueue(
        list: (IMusic.IMusicItem | IMusicItemSlim)[],
        options?: { startItem?: IMedia.IMediaBase; fromSheetId?: string },
    ): Promise<void> {
        const startItem = options?.startItem;
        const startIndex = startItem ? list.findIndex((it) => isSameMedia(it, startItem)) : 0;

        this.playQueue.setQueue(list, {
            playIndex: Math.max(startIndex, 0),
            fromSheetId: options?.fromSheetId,
        });
        await this.playIndex(Math.max(startIndex, 0));
    }

    /** 手动切到下一首（与 repeatMode 无关，始终前进） */
    async skipToNext(): Promise<void> {
        if (this.playQueue.isEmpty) {
            this.clearPlayback();
            return;
        }
        await this.playIndex(this.playQueue.getNextIndex());
    }

    /** 手动切到上一首（与 repeatMode 无关，始终后退） */
    async skipToPrev(): Promise<void> {
        if (this.playQueue.isEmpty) {
            this.clearPlayback();
            return;
        }
        await this.playIndex(this.playQueue.getPrevIndex());
    }

    /** 下一首播放：将歌曲插入当前播放曲目之后 */
    addNext(items: (IMusic.IMusicItem | IMusicItemSlim)[]): void {
        this.playQueue.addNext(items);
    }

    /**
     * 追加到当前队列末尾，不打断正在播放的歌。
     * 已在队列里的歌不再重复加入。返回实际加入的数量。
     */
    appendToQueue(items: (IMusic.IMusicItem | IMusicItemSlim)[]): number {
        if (items.length === 0) return 0;
        const existing = new Set(
            this.playQueue.queue.map((item) => compositeKey(item.platform, String(item.id))),
        );
        const fresh: (IMusic.IMusicItem | IMusicItemSlim)[] = [];
        for (const item of items) {
            const key = compositeKey(item.platform, String(item.id));
            if (existing.has(key)) continue;
            existing.add(key);
            fresh.push(item);
        }
        if (fresh.length === 0) return 0;
        this.playQueue.append(fresh);
        return fresh.length;
    }

    /** 从队列中移除歌曲。若移除了当前正在播放的曲目，自动切到下一首或清空 */
    async removeMusic(targets: IMedia.IMediaBase | IMedia.IMediaBase[]): Promise<void> {
        const currentMusic = this.playQueue.getCurrentMusic();
        const currentIdx = this.playQueue.getCurrentIndex();
        const bases = Array.isArray(targets) ? targets : [targets];
        const wasCurrentRemoved =
            currentMusic != null && bases.some((t) => isSameMedia(t, currentMusic));

        this.playQueue.remove(targets);

        if (wasCurrentRemoved) {
            if (!this.playQueue.isEmpty) {
                // 有下一首：播放原位置（被删歌曲的后继者现在占据此位置）
                const nextIdx = Math.min(currentIdx, this.playQueue.queue.length - 1);
                await this.playIndex(nextIdx);
            } else {
                this.clearPlayback();
            }
        }
    }

    pause(): void {
        this.audioController.pause();
    }

    resume(): void {
        this.userAskedToPlay = true;
        const music = store.get(currentMusicAtom);
        if (this.audioController.hasUsableSource) {
            this.audioController.play();
            return;
        }
        if (!music || store.get(playerStateAtom) === PlayerState.Buffering) return;
        store.set(playerStateAtom, PlayerState.Buffering);
        void this.playVisibleTrack(music);
    }

    /**
     * 播放栏上这首歌可能已经不在队列里：上次的列表过几天没对上编号，
     * 或启动时音源没准备好。这时按播放栏上的歌重新取地址。
     */
    private async playVisibleTrack(music: IMusicItemSlim): Promise<void> {
        try {
            await this.playQueue.setup();
            if (!this.isCurrentMusic(music)) return;
            const idx = this.playQueue.findIndex(music);
            if (idx >= 0) {
                await this.playIndex(idx, { restartOnSameMedia: true });
                return;
            }
            await this.playMusic(music as IMusic.IMusicItem);
        } catch (error) {
            if (!this.isCurrentMusic(music)) return;
            store.set(playerStateAtom, PlayerState.Paused);
            console.error('[TrackPlayer] resume visible track failed:', error);
        }
    }

    togglePlayPause(): void {
        if (this.audioController.isHeldPaused) {
            this.resume();
        } else {
            this.pause();
        }
    }

    /**
     * 默认播放平台刚改完，正在听的歌立刻改用这一家，并从当前进度继续。
     * 选「跟随歌曲来源」时改回歌曲自己的平台。
     */
    async applyConfiguredPlaybackPlugin(hash: string): Promise<boolean> {
        const musicItem = store.get(currentMusicAtom);
        if (!musicItem || isRadioBrowserMedia(musicItem)) return false;
        const targetHash =
            hash || pluginManager.getPluginByPlatform(musicItem.platform)?.hash || '';
        if (!targetHash || targetHash === this.activeSourceHash) return true;
        return this.switchToPlugin(targetHash);
    }

    /** 立刻停掉当前声音并进入缓冲，播放按钮和来源名马上有变化。 */
    private showSourceSwitchPending(plugin?: IPlugin.IPluginDelegate): IPlaybackSourceInfo | null {
        const previous = store.get(playbackSourceAtom);
        this.audioController.pause(true);
        store.set(playerStateAtom, PlayerState.Buffering);
        if (plugin) {
            store.set(playbackSourceAtom, {
                platform: pluginPlatformLabel(plugin),
                pluginHash: plugin.hash,
                fallback: false,
            });
        }
        return previous;
    }

    private resumeInterruptedSource(previous: IPlaybackSourceInfo | null, resumeAt: number): void {
        store.set(playbackSourceAtom, previous);
        this.audioController.play();
        if (resumeAt > 1) this.seekAfterSourceChange(resumeAt);
        this.lastProgressAt = Date.now();
        this.lastProgressTime = resumeAt;
    }

    /** 播放栏点选某个已开启的音源，从当前进度改播这一家。 */
    async switchToPlugin(hash: string): Promise<boolean> {
        const musicItem = store.get(currentMusicAtom);
        if (!musicItem || isRadioBrowserMedia(musicItem) || this.switchingSource) return false;
        if (!hash || hash === this.activeSourceHash) return true;
        const plugin = pluginManager.getPluginByHash(hash);
        if (!plugin?.supportedMethod.includes('getMediaSource')) return false;
        if (pluginManager.getPluginMeta()[hash]?.playbackEnabled === false) return false;
        if (pluginManager.getPluginMeta()[hash]?.enabled === false) return false;

        this.switchingSource = true;
        this.ignorePlayErrorUntil = Date.now() + 8000;
        const resumeAt = store.get(progressAtom).currentTime;
        const previousSource = this.showSourceSwitchPending(plugin);
        try {
            const sourceMusic = await this.getPlayableMusicItem(musicItem);
            if (!this.isCurrentMusic(musicItem)) return false;
            const attempt = ++this.playbackAttempt;
            const hit = await this.withTimeout(this.resolvePluginSource(sourceMusic, plugin), 8000);
            if (!hit?.result.url || !this.isCurrentMusic(musicItem)) {
                if (this.isCurrentMusic(musicItem)) {
                    showToast(i18n.t('playback.switch_source_failed'), { type: 'warn' });
                    this.resumeInterruptedSource(previousSource, resumeAt);
                }
                return false;
            }
            const prepared = await this.prepareAudibleSource(
                hit.result,
                hit.musicItem,
                sourceMusic,
                musicItem,
                attempt,
                false,
                true,
            );
            if (!prepared || !this.isCurrentMusic(musicItem)) {
                if (this.isCurrentMusic(musicItem)) {
                    this.resumeInterruptedSource(previousSource, resumeAt);
                }
                return false;
            }
            this.rememberActiveSource(prepared.playbackItem, prepared.result.url);
            this.markPlaybackSource(prepared.playbackItem.platform, sourceMusic.platform, false);
            this.audioController.play();
            if (resumeAt > 1) this.seekAfterSourceChange(resumeAt);
            this.armPlaybackStartWatch(musicItem, attempt);
            this.lastProgressAt = Date.now();
            this.lastProgressTime = resumeAt;
            return true;
        } finally {
            this.switchingSource = false;
        }
    }

    /** 当前地址卡顿时，换到另一个插件的音源，并从刚才的进度继续播。 */
    switchSource(): void {
        const musicItem = store.get(currentMusicAtom);
        if (!musicItem || isRadioBrowserMedia(musicItem)) return;
        void this.switchToAnotherSource(musicItem, {
            resumeAt: store.get(progressAtom).currentTime,
            manual: true,
        });
    }

    seekTo(seconds: number): void {
        if (isRadioBrowserMedia(store.get(currentMusicAtom))) return;
        this.audioController.seekTo(seconds);
    }

    // ─── 队列代理 ───

    getPlayQueue(): PlayQueue {
        return this.playQueue;
    }

    /** 重置播放器：清空当前播放状态 + 清空队列 */
    reset(): void {
        this.clearPlayback();
        this.playQueue.clear();
    }

    // ─── 设置 ───

    setVolume(volume: number): void {
        this.audioController.setVolume(volume);
        // volumeChange 事件会自动更新 atom 和 localStorage
    }

    setSpeed(speed: number): void {
        if (isRadioBrowserMedia(store.get(currentMusicAtom))) return;
        this.audioController.setSpeed(speed);
    }

    async setQuality(quality: IMusic.IQualityKey): Promise<boolean> {
        const prevQuality = store.get(qualityAtom);
        store.set(qualityAtom, quality);
        syncKV.set('player.currentQuality', quality);
        if (!this.audioController) return true;

        const current = this.playQueue.getCurrentMusic();
        if (isRadioBrowserMedia(current)) {
            store.set(qualityAtom, prevQuality);
            syncKV.set('player.currentQuality', prevQuality);
            return false;
        }
        if (!current || quality === prevQuality) return true;

        const currentTime = store.get(progressAtom).currentTime;
        const wasPlaying = this.audioController.playerState === PlayerState.Playing;

        try {
            store.set(playerStateAtom, PlayerState.Buffering);

            const fullItem =
                (await musicSheet.getRawMusicItem(current.platform, current.id)) ??
                this.playQueue.getRawItem(current);
            const musicItem = fullItem ?? (current as IMusic.IMusicItem);

            // 切换音质：仅在音质匹配时使用本地文件
            const localSource = await this.tryLocalSource(musicItem, quality);
            const result = localSource ?? (await this.resolveMediaSource(musicItem, quality));

            if (result?.url && this.isCurrentMusic(current)) {
                this.audioController.setTrackSource(result, musicItem);
                this.rememberActiveSource(musicItem, result.url);
                this.markPlaybackSource(musicItem.platform);
                this.audioController.seekTo(currentTime);
                if (wasPlaying) this.audioController.play();
                return true;
            }
            store.set(playerStateAtom, wasPlaying ? PlayerState.Playing : PlayerState.Paused);
            return false;
        } catch {
            store.set(playerStateAtom, wasPlaying ? PlayerState.Playing : PlayerState.Paused);
            return false;
        }
    }

    setRepeatMode(mode: RepeatMode): void {
        const prev = store.get(repeatModeAtom);

        if (mode === RepeatMode.Shuffle && prev !== RepeatMode.Shuffle) {
            this.playQueue.enterShuffle();
        } else if (prev === RepeatMode.Shuffle && mode !== RepeatMode.Shuffle) {
            this.playQueue.exitShuffle();
        }

        store.set(repeatModeAtom, mode);
        syncKV.set('player.repeatMode', mode);
    }

    toggleRepeatMode(): void {
        const current = store.get(repeatModeAtom);
        this.setRepeatMode(REPEAT_MODE_MAP[current].next);
    }

    /** 获取用户歌词偏移（秒） */
    getLyricOffset(): number {
        return this.lyricManager.getUserOffset();
    }

    /** 设置用户歌词偏移（秒），正值提前，负值延后 */
    setLyricOffset(offset: number): void {
        this.lyricManager.setUserOffset(offset);
    }

    /** 强制重新加载当前歌曲歌词（关联/取消关联歌词后调用） */
    async refreshLyric(): Promise<void> {
        const musicItem = store.get(currentMusicAtom);
        if (!musicItem || isRadioBrowserMedia(musicItem)) return;
        await this.lyricManager.refreshLyric(musicItem as IMusic.IMusicItem);
    }

    async setAudioOutputDevice(deviceId?: string): Promise<void> {
        await this.audioController.setSinkId(deviceId ?? '');
    }

    /** 清空当前播放状态 */
    clearPlayback(): void {
        this.audioController.reset();
        this.lyricManager.reset();
        this.resetSourceRetryState();
        store.set(currentMusicAtom, null);
        store.set(playerStateAtom, PlayerState.None);
        store.set(playbackSourceAtom, null);
        this.resetProgress();
        syncKV.remove('player.currentMusic');
    }

    // ─── 事件绑定 ───

    private async syncWakeLock(state: PlayerState): Promise<void> {
        const enabled = appConfig.getConfigByKey('playMusic.preventSleep') === true;
        if (!enabled || state !== PlayerState.Playing) {
            const lock = this.wakeLock;
            this.wakeLock = null;
            await lock?.release().catch(() => {});
            return;
        }
        if (this.wakeLock || typeof navigator === 'undefined' || !navigator.wakeLock) return;
        try {
            this.wakeLock = await navigator.wakeLock.request('screen');
        } catch {
            this.wakeLock = null;
        }
    }

    private publishOpenApiStatus(): void {
        const music = store.get(currentMusicAtom);
        const state = store.get(playerStateAtom);
        void tauriInvoke('open_api_set_status', {
            status: JSON.stringify({
                state,
                title: music?.title ?? '',
                artist: music?.artist ?? '',
                id: music?.id ?? '',
                platform: music?.platform ?? '',
            }),
        });
    }

    private ignoreExternalPlayUntil = 0;

    /**
     * 托盘、任务栏按钮和系统媒体键会成对到达。
     * 只要其中一次是暂停，短时间内跟来的播放一律丢掉，避免刚停下又被拉开第二路。
     */
    private externalPlayPause(action: 'play' | 'pause' | 'toggle'): void {
        const pausing =
            action === 'pause' || (action === 'toggle' && !this.audioController.isHeldPaused);
        if (pausing) {
            this.ignoreExternalPlayUntil = Date.now() + 600;
            this.pause();
            return;
        }
        if (Date.now() < this.ignoreExternalPlayUntil) return;
        this.resume();
    }

    private bindOpenApi(): void {
        void tauriListen<string>('open-api', (action) => {
            if (action === 'next') void this.skipToNext();
            else if (action === 'previous') void this.skipToPrev();
            else if (action === 'pause') this.externalPlayPause('pause');
            else if (action === 'play') this.externalPlayPause('play');
            else this.externalPlayPause('toggle');
        });
    }

    private startOpenApi(): void {
        const start = () => {
            if (appConfig.getConfigByKey('openApi.enable') === true) {
                void tauriInvoke('open_api_start', {
                    port: appConfig.getConfigByKey('openApi.port') ?? 23330,
                    allowLan: appConfig.getConfigByKey('openApi.allowLan') === true,
                });
                this.publishOpenApiStatus();
            }
            void this.syncWakeLock(store.get(playerStateAtom));
        };
        start();
        appConfig.onConfigUpdated(start);
    }

    private bindAudioEvents(): void {
        this.audioController.on('stateChange', (state) => {
            store.set(playerStateAtom, state);
            void tauriInvoke('taskbar_toolbar_set_playing', {
                playing: state === PlayerState.Playing,
            });
            if (state === PlayerState.Playing) {
                this.markSourceHealthy(this.activeSourceKey, this.activeSourceHash);
            }
            void this.syncWakeLock(state);
            this.publishOpenApiStatus();
            if (state === PlayerState.Paused) {
                syncKV.set('player.currentProgress', store.get(progressAtom).currentTime);
            }
        });

        this.audioController.on('waiting', () => {
            const currentTime = store.get(progressAtom).currentTime;
            if (currentTime < 1 || this.stallArmedAt) return;
            this.stallArmedAt = Date.now();
        });

        this.audioController.on('timeUpdate', (progress) => {
            store.set(progressAtom, progress);
            this.notePlaybackProgress(progress.currentTime);
            this.lyricManager.updatePosition(progress.currentTime);

            // 每 10 秒写一次 localStorage，最大丢失 10 秒进度
            const now = Date.now();
            if (now - this.lastProgressWriteTime >= this.PROGRESS_WRITE_INTERVAL) {
                syncKV.set('player.currentProgress', progress.currentTime);
                this.lastProgressWriteTime = now;
            }
        });

        this.audioController.on('ended', async () => {
            this.resetProgress();
            if (isRadioBrowserMedia(store.get(currentMusicAtom))) {
                store.set(playerStateAtom, PlayerState.Paused);
                return;
            }
            const repeatMode = store.get(repeatModeAtom);
            if (repeatMode === RepeatMode.Loop) {
                // 自然播完 + 单曲循环 → 重播
                await this.playIndex(this.playQueue.getCurrentIndex(), {
                    restartOnSameMedia: true,
                });
            } else if (appConfig.getConfigByKey('playMusic.autoCleanPlayed') === true) {
                const current = this.playQueue.getCurrentMusic();
                if (current) await this.removeMusic(current);
            } else {
                await this.playIndex(this.playQueue.getNextIndex());
            }
        });

        this.audioController.on('error', (_reason, _detail) => {
            const queued = this.playQueue.getCurrentMusic();
            const visible = this.userAskedToPlay ? store.get(currentMusicAtom) : null;
            this.handlePlayError(queued ?? visible, _detail).catch((err) => {
                console.error('[TrackPlayer] handle play error failed:', err);
            });
        });

        this.audioController.on('volumeChange', (volume) => {
            store.set(volumeAtom, volume);
            syncKV.set('player.volume', volume);
        });

        this.audioController.on('speedChange', (speed) => {
            if (isRadioBrowserMedia(store.get(currentMusicAtom))) return;
            store.set(speedAtom, speed);
            syncKV.set('player.speed', speed);
        });
    }

    private bindTaskbarToolbar(): void {
        void tauriInvoke('taskbar_toolbar_install');
        void tauriListen<string>('taskbar-media', (command) => {
            if (command === 'previous') void this.skipToPrev();
            else if (command === 'next') void this.skipToNext();
            else if (command === 'play-pause') this.externalPlayPause('toggle');
        });
        void tauriListen('tray-menu-open', () => {
            publishTrayPlayer();
        });
        this.startTaskbarCaption();
    }

    private captionOffset = 0;

    /** 任务栏悬停时显示的是窗口标题。歌名较长时逐字滚动。 */
    private startTaskbarCaption(): void {
        const tick = () => {
            const music = store.get(currentMusicAtom);
            const base = music?.title
                ? [music.title, music.artist].filter(Boolean).join(' · ')
                : 'Free Music Online';
            let title = base;
            if ([...base].length > 18) {
                const loop = `${base}    `;
                const chars = [...loop];
                const width = 18;
                const start = this.captionOffset % chars.length;
                title = [...chars, ...chars].slice(start, start + width).join('');
                this.captionOffset += 1;
            } else {
                this.captionOffset = 0;
            }
            void tauriInvoke('taskbar_set_caption', { title });
        };
        tick();
        window.setInterval(tick, 400);
    }

    private bindAppSyncCommands(): void {
        appSync.onCommand('play/pause', () => this.togglePlayPause());
        appSync.onCommand('skip-next', () => this.skipToNext());
        appSync.onCommand('skip-previous', () => this.skipToPrev());
        appSync.onCommand('volume-up', () =>
            this.setVolume(Math.min(1, store.get(volumeAtom) + 0.05)),
        );
        appSync.onCommand('volume-down', () =>
            this.setVolume(Math.max(0, store.get(volumeAtom) - 0.05)),
        );
        appSync.onCommand('set-repeat-mode', (mode) => this.setRepeatMode(mode));
        appSync.onCommand('seek', (seconds) => {
            if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return;
            this.seekTo(Math.max(0, seconds));
        });
        appSync.onCommand('like/dislike', () => {
            const music = store.get(currentMusicAtom);
            if (!music) return;
            if (isRadioBrowserMedia(music)) {
                if (musicSheet.isRadioFavorite(music)) musicSheet.removeRadioFavorite(music);
                else musicSheet.addRadioFavorite(music);
            } else if (musicSheet.isFavoriteMusic(music)) {
                musicSheet.removeMusicFromFavorite(music);
            } else {
                musicSheet.addMusicToFavorite(music);
            }
        });
    }

    private bindMediaSession(): void {
        bindMediaSessionHandlers({
            nexttrack: () => this.skipToNext(),
            previoustrack: () => this.skipToPrev(),
            play: () => this.externalPlayPause('play'),
            pause: () => this.externalPlayPause('pause'),
        });
    }

    // ─── 错误处理 ───

    private async handlePlayError(musicItem: IMusicItemSlim | null, _error?: any): Promise<void> {
        if (Date.now() < this.ignorePlayErrorUntil) return;
        if (musicItem && !this.isCurrentMusic(musicItem)) return;
        if (this.handlingPlayError) return;
        this.handlingPlayError = true;
        this.resetProgress();

        try {
            await this.recoverFromPlayError(musicItem, _error);
        } finally {
            this.handlingPlayError = false;
        }
    }

    private async recoverFromPlayError(
        musicItem: IMusicItemSlim | null,
        error?: unknown,
    ): Promise<void> {
        if (isRadioBrowserMedia(musicItem)) {
            this.audioController.reset();
            store.set(playerStateAtom, PlayerState.Paused);
            this.consecutiveErrors = 0;
            this.resetSourceRetryState();
            showToast(i18n.t('radio.play_failed'), { type: 'warn' });
            return;
        }

        const failedCurrentSource =
            !!musicItem &&
            !!this.activePlaybackItem &&
            isSameSong(this.activePlaybackItem, musicItem);
        if (failedCurrentSource && this.activeSourceHash) {
            this.sourceRetryTriedHashes.add(this.activeSourceHash);
            this.markSourceUnhealthy(this.activeSourceKey);
        }

        this.consecutiveErrors++;

        const behavior = appConfig.getConfigByKey('playMusic.playError') ?? 'retry_with_source';

        if (
            behavior === 'retry_with_source' &&
            musicItem &&
            this.consecutiveErrors < this.MAX_CONSECUTIVE_ERRORS
        ) {
            const retried = await this.retryWithAlternativeSource(musicItem);
            if (retried) return;
        }

        if (
            (behavior === 'skip' || behavior === 'retry_with_source') &&
            this.playQueue.queue.length > 1 &&
            this.consecutiveErrors < this.MAX_CONSECUTIVE_ERRORS
        ) {
            // 主路径：跳到下一首
            await delay(500);
            if (musicItem && this.isCurrentMusic(musicItem)) {
                this.noticeMissingSource(musicItem, error);
                await this.skipToNext();
            }
        } else if (this.consecutiveErrors >= this.MAX_CONSECUTIVE_ERRORS) {
            this.consecutiveErrors = 0;
            this.resetSourceRetryState();
            if (this.playQueue.queue.length > 1 && musicItem && this.isCurrentMusic(musicItem)) {
                await this.skipToNext();
                return;
            }
            store.set(playerStateAtom, PlayerState.Paused);
        } else {
            // 单曲队列 / 非 skip 配置，暂停
            store.set(playerStateAtom, PlayerState.Paused);
        }
    }

    private async retryWithAlternativeSource(
        musicItem: IMusicItemSlim,
        options?: { resumeAt?: number; fromPlatform?: string; toastKey?: string },
    ): Promise<boolean> {
        if (!this.isCurrentMusic(musicItem)) return false;

        const sourceMusic = await this.getPlayableMusicItem(musicItem);
        if (!this.isCurrentMusic(musicItem)) return false;

        store.set(playerStateAtom, PlayerState.Buffering);
        const prefetch = this.pendingAlternative;
        this.pendingAlternative = null;
        const alt = prefetch
            ? await prefetch
            : await this.findAlternativeSource(sourceMusic, this.playbackAttempt);
        const attempt = ++this.playbackAttempt;
        if (!alt || !this.isCurrentMusic(musicItem)) {
            if (store.get(playerStateAtom) === PlayerState.Buffering) {
                store.set(playerStateAtom, PlayerState.Playing);
            }
            return false;
        }

        const prepared = await this.prepareAudibleSource(
            alt.result,
            alt.musicItem,
            sourceMusic,
            musicItem,
            attempt,
            false,
            true,
        );
        if (!prepared || !this.isCurrentMusic(musicItem)) return false;

        const quality = this.configuredQuality();
        store.set(qualityAtom, quality);
        syncKV.set('player.currentQuality', quality);
        this.ignorePlayErrorUntil = Date.now() + 800;
        this.rememberActiveSource(prepared.playbackItem, prepared.result.url);
        this.markPlaybackSource(
            prepared.playbackItem.platform,
            options?.fromPlatform ?? sourceMusic.platform,
            options?.toastKey
                ? true
                : this.consumeFallbackNotice(this.sourceIdentity(sourceMusic).key),
            options?.toastKey,
        );
        this.audioController.play();
        const resumeAt = options?.resumeAt ?? 0;
        if (resumeAt > 1) this.seekAfterSourceChange(resumeAt);
        this.armPlaybackStartWatch(musicItem, attempt);
        this.lastProgressAt = Date.now();
        this.lastProgressTime = resumeAt;
        return true;
    }

    /** 播放中进度停住，或用户点了换源，就换一个插件地址并从原进度续播。 */
    private async switchToAnotherSource(
        musicItem: IMusicItemSlim,
        options: { resumeAt: number; manual: boolean },
    ): Promise<boolean> {
        if (this.switchingSource || !this.isCurrentMusic(musicItem)) return false;
        this.switchingSource = true;
        this.ignorePlayErrorUntil = Date.now() + 8000;
        if (this.activeSourceHash) this.sourceRetryTriedHashes.add(this.activeSourceHash);
        this.markSourceUnhealthy(this.activeSourceKey);
        const fromPlatform = store.get(playbackSourceAtom)?.platform ?? musicItem.platform;
        const previousSource = this.showSourceSwitchPending();
        try {
            if (this.fallbackPlugins(await this.getPlayableMusicItem(musicItem)).length === 0) {
                if (options.manual && this.isCurrentMusic(musicItem)) {
                    showToast(i18n.t('playback.switch_source_failed'), { type: 'warn' });
                    this.resumeInterruptedSource(previousSource, options.resumeAt);
                }
                this.stallRetryNotBefore = Date.now() + 20_000;
                return false;
            }
            const switched = await this.retryWithAlternativeSource(musicItem, {
                resumeAt: options.resumeAt,
                fromPlatform,
                toastKey: 'playback.source_switch_toast',
            });
            if (!switched && this.isCurrentMusic(musicItem)) {
                if (options.manual) {
                    showToast(i18n.t('playback.switch_source_failed'), { type: 'warn' });
                    this.resumeInterruptedSource(previousSource, options.resumeAt);
                } else {
                    this.stallRetryNotBefore = Date.now() + 20_000;
                    this.ignorePlayErrorUntil = 0;
                    void this.handlePlayError(musicItem);
                }
            }
            return switched;
        } finally {
            this.switchingSource = false;
            this.lastProgressAt = Date.now();
        }
    }

    private notePlaybackProgress(currentTime: number): void {
        if (Math.abs(currentTime - this.lastProgressTime) > 0.2) {
            this.lastProgressTime = currentTime;
            this.lastProgressAt = Date.now();
            this.stallArmedAt = 0;
            this.stallReloads = 0;
            this.bufferFrozenAt = 0;
            this.consecutiveErrors = 0;
        }
        this.notePlaybackThroughput(currentTime);
    }

    /** 播放推进之后读这一次网络下载速度。失败和缓存命中没有记录，不计入平均。 */
    private notePlaybackThroughput(currentTime: number): void {
        if (this.throughputNoted || currentTime < 2) return;
        const url = this.activeSourceUrl;
        const hash = this.activeSourceHash;
        if (!url.startsWith('http') || !hash || this.throughputPending) return;
        const now = Date.now();
        if (now - this.throughputTriedAt < 2000) return;
        this.throughputTriedAt = now;
        this.throughputPending = true;
        void tauriInvoke<number | null>('forwarder_transfer_speed', { url })
            .then((bytesPerSec) => {
                this.throughputPending = false;
                if (hash !== this.activeSourceHash) return;
                if (bytesPerSec && bytesPerSec > 0) {
                    this.throughputNoted = true;
                    rememberPlaybackThroughput(hash, bytesPerSec);
                    return;
                }
                if (currentTime > 20) this.throughputNoted = true;
            })
            .catch(() => {
                this.throughputPending = false;
                if (currentTime > 20) this.throughputNoted = true;
            });
    }

    /**
     * 浏览器下载够了就会自己停下，这时的网络状态是空闲，属于正常。
     * 它一直在要数据、缓冲却不再增长，说明这条连接已经不给数据。
     * 这里在缓冲还没播完时就拆掉重拉，声音就不会停几分钟。
     */
    private watchStalledPlayback(): void {
        window.setInterval(() => {
            const now = Date.now();
            if (this.switchingSource || now < this.stallRetryNotBefore) return;

            const waiting = this.audioController.isWaitingForData;
            const bufferedEnd = this.audioController.bufferedEnd;
            const starving = this.audioController.isStarvingNetwork;
            // 已缓冲的时间点可以读时才信它。个别流不报缓冲区间，只能看 readyState。
            const stalledNetwork = waiting || (bufferedEnd > 0 && starving);
            if (bufferedEnd > this.lastBufferedEnd + 0.3) {
                this.lastBufferedEnd = bufferedEnd;
                this.bufferFrozenAt = 0;
            } else if (stalledNetwork) {
                if (!this.bufferFrozenAt) this.bufferFrozenAt = now;
            } else {
                this.bufferFrozenAt = 0;
            }

            // 最小化或收到托盘后，时钟可能停，但缓冲还够。这时不要拆掉还在响的声音。
            // 缓冲已经见底或连接已经不给数据，窗口藏着也要重拉。
            if (document.hidden && !stalledNetwork) {
                this.lastProgressAt = now;
                this.stallArmedAt = 0;
                this.bufferFrozenAt = 0;
                return;
            }
            const state = store.get(playerStateAtom);
            if (state !== PlayerState.Playing && state !== PlayerState.Buffering) {
                this.lastProgressAt = now;
                this.bufferFrozenAt = 0;
                return;
            }
            const musicItem = store.get(currentMusicAtom);
            if (!musicItem || isRadioBrowserMedia(musicItem)) return;
            const liveTime = this.audioController.currentTime;
            if (liveTime > this.lastProgressTime + 0.2) {
                this.notePlaybackProgress(liveTime);
                return;
            }
            const progress = store.get(progressAtom);
            if (state === PlayerState.Buffering && liveTime < 0.5 && progress.currentTime < 0.5) {
                return;
            }
            if (!this.lastProgressAt) {
                this.lastProgressAt = now;
                return;
            }
            const bufferFrozen =
                this.bufferFrozenAt > 0 &&
                now - this.bufferFrozenAt >= TrackPlayer.BUFFER_STALL_RELOAD_MS;
            const bufferLow = waiting || bufferedEnd - liveTime < TrackPlayer.BUFFER_RELOAD_LEAD;
            if (
                stalledNetwork &&
                bufferFrozen &&
                bufferLow &&
                liveTime > 1 &&
                this.stallReloads < TrackPlayer.MAX_STALL_RELOADS
            ) {
                this.stallReloads += 1;
                this.bufferFrozenAt = 0;
                this.lastBufferedEnd = bufferedEnd;
                this.lastProgressAt = now;
                this.stallArmedAt = 0;
                this.stallRetryNotBefore = now + TrackPlayer.STALL_RELOAD_RETRY_MS;
                this.audioController.reloadKeepingPlace();
                return;
            }
            const armedStall =
                this.stallArmedAt > 0 && now - this.stallArmedAt >= TrackPlayer.STALL_SWITCH_MS;
            if (!armedStall && now - this.lastProgressAt < TrackPlayer.STALL_SWITCH_MS) {
                return;
            }
            this.stallArmedAt = 0;
            this.lastProgressAt = now;
            this.stallReloads = 0;
            void this.switchToAnotherSource(musicItem, {
                resumeAt: progress.currentTime,
                manual: false,
            });
        }, 1000);
    }

    private seekAfterSourceChange(seconds: number): void {
        const apply = () => this.audioController.seekTo(seconds);
        apply();
        window.setTimeout(apply, 400);
    }

    /**
     * 设置里选中的平台最先试；选「跟随歌曲来源」时先试歌曲自带平台。
     * 这两处都没有地址，才按已经播通过的源和检测耗时换。
     * 某一首歌没有地址只跳过这一次，不把这个源从优先名单里划掉。
     */
    private async resolvePlayableSource(
        musicItem: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
        attempt: number,
    ): Promise<{
        result: IPlugin.IMediaSourceResult;
        musicItem: IMusic.IMusicItem;
        fallbackFrom?: string;
        notify: boolean;
    } | null> {
        const preferred = await this.resolveConfiguredPlaybackSource(musicItem, quality, attempt);
        if (preferred) return preferred;

        const identity = this.sourceIdentity(musicItem);
        for (const plugin of this.fallbackPlugins(musicItem)) {
            if (attempt !== this.playbackAttempt) return null;
            const hit = await this.withTimeout(
                this.resolvePluginSource(musicItem, plugin),
                TrackPlayer.SOURCE_RESOLVE_TIMEOUT_MS,
            );
            if (attempt !== this.playbackAttempt) return null;
            if (!hit?.result?.url) {
                this.sourceRetryTriedHashes.add(plugin.hash);
                continue;
            }
            const switched = hit.musicItem.platform !== musicItem.platform;
            return {
                result: hit.result,
                musicItem: hit.musicItem,
                fallbackFrom: switched ? musicItem.platform : undefined,
                notify: switched && this.consumeFallbackNotice(identity.key),
            };
        }
        return null;
    }

    /** 插件总开关关掉后，不进入播放候选。各平台自己的开关不动。 */
    private playbackCandidatePlugins(): IPlugin.IPluginDelegate[] {
        const meta = pluginManager.getPluginMeta();
        return pluginManager
            .getSortedSupportedPlugin('getMediaSource')
            .filter((plugin) => meta[plugin.hash]?.playbackEnabled !== false);
    }

    private canTryPlugin(hash: string): boolean {
        if (!hash || this.sourceRetryTriedHashes.has(hash) || this.previewSkipHashes.has(hash)) {
            return false;
        }
        // 刚失败的源先冷却，已经播通过的源也一样，避免坏线路每次都排到最前。
        return !this.isSourceUnhealthy(hash);
    }

    private async findAlternativeSource(
        sourceMusic: IMusic.IMusicItem,
        attempt: number,
    ): Promise<IAlternativeSourceHit | null> {
        const plugins = this.fallbackPlugins(sourceMusic);
        if (plugins.length === 0 || attempt !== this.playbackAttempt) return null;

        // 按检测延迟从快到慢逐个调用。并行抢最先返回的结果会让平台来回换。
        for (const plugin of plugins.slice(0, 3)) {
            if (attempt !== this.playbackAttempt) return null;
            const hit = await this.withTimeout(
                this.resolvePluginSource(sourceMusic, plugin),
                TrackPlayer.SOURCE_RESOLVE_TIMEOUT_MS,
            );
            if (attempt !== this.playbackAttempt) return null;
            if (hit) return hit;
        }
        return null;
    }

    private fallbackPlugins(musicItem: IMusic.IMusicItem): IPlugin.IPluginDelegate[] {
        const originalHash = this.sourceIdentity(musicItem).hash;
        const plugins = this.playbackCandidatePlugins().filter(
            (plugin) => plugin.hash !== originalHash && this.canTryPlugin(plugin.hash),
        );
        const configured = appConfig.getConfigByKey('playMusic.defaultPlaybackPlugin') ?? '';
        return [...plugins].sort((left, right) => {
            const preferred =
                Number(configured !== '' && right.hash === configured) -
                Number(configured !== '' && left.hash === configured);
            if (preferred !== 0) return preferred;
            return (
                playbackSourceRank(
                    left.hash,
                    originalHash,
                    this.provenPlaybackHashes,
                    getPluginPlaybackLatency(left.hash),
                    getPluginPlaybackThroughput(left.hash)?.bytesPerSec ?? null,
                ) -
                playbackSourceRank(
                    right.hash,
                    originalHash,
                    this.provenPlaybackHashes,
                    getPluginPlaybackLatency(right.hash),
                    getPluginPlaybackThroughput(right.hash)?.bytesPerSec ?? null,
                )
            );
        });
    }

    /**
     * 用户指定的平台先取地址。指定平台就是歌曲自带平台，或没指定时，直接取原平台。
     * 成功不算自动换源，不弹换源提示。失败后才把位置让给优选。
     */
    private async resolveConfiguredPlaybackSource(
        musicItem: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
        attempt: number,
    ): Promise<{
        result: IPlugin.IMediaSourceResult;
        musicItem: IMusic.IMusicItem;
        fallbackFrom?: string;
        notify: boolean;
    } | null> {
        const identity = this.sourceIdentity(musicItem);
        const plugin = this.configuredPlaybackPlugin();
        const skipped = (hash: string) =>
            this.sourceRetryTriedHashes.has(hash) || this.previewSkipHashes.has(hash);
        const selectedOther = !!plugin && plugin.hash !== identity.hash && !skipped(plugin.hash);

        if (selectedOther && plugin) {
            const hit = await this.withTimeout(
                this.resolvePluginSource(musicItem, plugin),
                TrackPlayer.DIRECT_SOURCE_TIMEOUT_MS,
            );
            if (attempt !== this.playbackAttempt) return null;
            if (hit?.result?.url) {
                return { result: hit.result, musicItem: hit.musicItem, notify: false };
            }
            this.sourceRetryTriedHashes.add(plugin.hash);
        }

        const selectionIsOriginal = !plugin || plugin.hash === identity.hash;
        if (selectionIsOriginal && identity.hash && skipped(identity.hash)) return null;
        if (!selectionIsOriginal && !this.canTryOriginal(identity)) return null;
        const direct = await this.withTimeout(
            this.resolveMediaSource(musicItem, quality),
            TrackPlayer.DIRECT_SOURCE_TIMEOUT_MS,
        );
        if (attempt !== this.playbackAttempt) return null;
        if (direct?.url) return { result: direct, musicItem, notify: false };
        if (identity.hash) this.sourceRetryTriedHashes.add(identity.hash);
        return null;
    }

    private canTryOriginal(identity: { key: string; hash: string }): boolean {
        if (identity.hash) return this.canTryPlugin(identity.hash);
        return (
            !this.sourceRetryTriedHashes.has(identity.key) && !this.isSourceUnhealthy(identity.key)
        );
    }

    private configuredPlaybackPlugin(): IPlugin.IPluginDelegate | null {
        const hash = appConfig.getConfigByKey('playMusic.defaultPlaybackPlugin');
        if (!hash) return null;
        const plugin = pluginManager.getPluginByHash(hash);
        if (!plugin?.supportedMethod.includes('getMediaSource')) return null;
        if (pluginManager.getPluginMeta()[plugin.hash]?.playbackEnabled === false) return null;
        return plugin;
    }

    /** 歌曲本来就是这个音源的曲目时，直接用编号取地址，不再按歌名重搜。 */
    private songBelongsToPlugin(
        musicItem: IMusic.IMusicItem,
        plugin: IPlugin.IPluginDelegate,
    ): boolean {
        if (musicItem.platform === plugin.platform) return true;
        const source = plugin.sourceKey;
        if (!source) return false;
        return musicItem.platform === source || catalogSourceOf(musicItem.platform) === source;
    }

    private async resolvePluginSource(
        sourceMusic: IMusic.IMusicItem,
        plugin: IPlugin.IPluginDelegate,
    ): Promise<IAlternativeSourceHit | null> {
        const candidateMusic = this.songBelongsToPlugin(sourceMusic, plugin)
            ? { ...sourceMusic, platform: plugin.platform }
            : await this.resolveAlternativeMusicItem(sourceMusic, plugin);
        if (!candidateMusic) return null;
        const quality = this.configuredQuality();
        const result = await pluginManager.adapters.getMediaSource({
            hash: plugin.hash,
            musicItem: candidateMusic,
            quality,
            qualityOrder: QUALITY_KEYS,
            qualityFallbackOrder: this.getQualityFallbackOrder(),
        });
        if (!result?.url) return null;
        return { result, musicItem: candidateMusic };
    }

    private sourceIdentity(musicItem: { platform: string }): { key: string; hash: string } {
        const hash = pluginManager.getPluginByPlatform(musicItem.platform)?.hash ?? '';
        return { key: hash || musicItem.platform, hash };
    }

    private isSourceUnhealthy(key: string): boolean {
        if (!key) return false;
        const until = this.sourceUnhealthyUntil.get(key) ?? 0;
        if (until <= Date.now()) {
            if (until) {
                this.sourceUnhealthyUntil.delete(key);
                this.sourceFailureAnnounced.delete(key);
            }
            return false;
        }
        return true;
    }

    private markSourceUnhealthy(key: string): void {
        if (!key) return;
        this.sourceUnhealthyUntil.set(key, Date.now() + TrackPlayer.SOURCE_UNHEALTHY_MS);
    }

    private markSourceHealthy(key: string, hash: string): void {
        if (!key) return;
        this.sourceUnhealthyUntil.delete(key);
        this.sourceFailureAnnounced.delete(key);
        if (!hash) return;
        this.provenPlaybackHashes.add(hash);
        rememberProvenPlaybackPlugin(hash);
    }

    private consumeFallbackNotice(key: string): boolean {
        if (!key || this.sourceFailureAnnounced.has(key)) return false;
        this.sourceFailureAnnounced.add(key);
        return true;
    }

    private rememberActiveSource(musicItem: IMusic.IMusicItem, url?: string): void {
        const identity = this.sourceIdentity(musicItem);
        this.activeSourceKey = identity.key;
        this.activeSourceHash = identity.hash;
        this.activePlaybackItem = musicItem;
        if (url && url !== this.activeSourceUrl) {
            this.activeSourceUrl = url;
            this.throughputNoted = false;
            this.throughputPending = false;
            this.throughputTriedAt = 0;
        }
    }

    private armPlaybackStartWatch(musicItem: IMusicItemSlim, attempt: number): void {
        const baseline = this.lastProgressTime;
        window.setTimeout(() => {
            if (attempt !== this.playbackAttempt || !this.isCurrentMusic(musicItem)) return;
            if (this.audioController.currentTime > baseline + 0.2) {
                this.markSourceHealthy(this.activeSourceKey, this.activeSourceHash);
                this.consecutiveErrors = 0;
                return;
            }
            this.handlePlayError(musicItem).catch((err) => {
                console.error('[TrackPlayer] playback start watch failed:', err);
            });
        }, TrackPlayer.PLAYBACK_START_TIMEOUT_MS);
    }

    private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
        return new Promise((resolve) => {
            const timer = window.setTimeout(() => resolve(null), ms);
            promise.then(
                (value) => {
                    window.clearTimeout(timer);
                    resolve(value);
                },
                () => {
                    window.clearTimeout(timer);
                    resolve(null);
                },
            );
        });
    }

    private async getPlayableMusicItem(musicItem: IMusicItemSlim): Promise<IMusic.IMusicItem> {
        const fullItem =
            (await musicSheet.getRawMusicItem(musicItem.platform, musicItem.id)) ??
            this.playQueue.getRawItem(musicItem);

        return fullItem ?? (musicItem as IMusic.IMusicItem);
    }

    private async resolveAlternativeMusicItem(
        sourceMusic: IMusic.IMusicItem,
        plugin: IPlugin.IPluginDelegate,
    ): Promise<IMusic.IMusicItem | null> {
        return this.searchAlternativeMusicItem(sourceMusic, plugin);
    }

    private async searchAlternativeMusicItem(
        sourceMusic: IMusic.IMusicItem,
        plugin: IPlugin.IPluginDelegate,
    ): Promise<IMusic.IMusicItem | null> {
        if (!sourceMusic.title?.trim()) return null;
        if (!plugin.supportedMethod.includes('search')) return null;
        if (plugin.supportedSearchType && !plugin.supportedSearchType.includes('music'))
            return null;

        try {
            for (const query of this.alternativeSearchQueries(sourceMusic)) {
                const result = await pluginManager.callPluginMethod({
                    hash: plugin.hash,
                    method: 'search',
                    args: [query, 1, 'music'],
                });
                const candidates = (result?.data ?? []) as IMusic.IMusicItem[];
                const best = this.pickBestAlternativeMusicItem(sourceMusic, candidates);
                if (!best) continue;
                return {
                    ...best,
                    id: String(best.id),
                    platform: plugin.platform,
                };
            }
            return null;
        } catch {
            return null;
        }
    }

    /** 先按去掉括号后的歌名加第一位歌手搜，再只搜歌名。括号里的中文副标题单独再搜一次。 */
    private alternativeSearchQueries(musicItem: IMusic.IMusicItem): string[] {
        const { main, extra } = this.titleSearchParts(musicItem.title);
        const artist = this.plainSearchText(
            String(musicItem.artist ?? '').split(/\/|、|,|，|;|；|&|＆/)[0] ?? '',
        );
        const withArtist = [main, artist].filter(Boolean).join(' ');
        return [...new Set([withArtist, main, extra].filter(Boolean))];
    }

    /** 括号外是主歌名。括号里如果是副标题而不是 DJ、现场这类标记，也拿去搜。 */
    private titleSearchParts(title?: string): { main: string; extra: string } {
        const extras: string[] = [];
        const main = String(title ?? '').replace(
            /（([^）]*)）|\(([^)]*)\)|【([^】]*)】|\[([^\]]*)\]/g,
            (_all, ...groups: string[]) => {
                const inner = groups.find((item) => item?.trim());
                if (inner && this.usefulSubtitle(inner)) extras.push(inner);
                return ' ';
            },
        );
        return { main: this.plainSearchText(main), extra: this.plainSearchText(extras[0] ?? '') };
    }

    private usefulSubtitle(value: string): boolean {
        const text = value.trim();
        if (!text || isUnwantedVariant('', text) || /^feat\.?/i.test(text)) return false;
        return /[\u4e00-\u9fff]/.test(text) || text.length >= 6;
    }

    /** 搜索词去掉撇号。插件常把 Don't 拆开，结果页里就没有这首歌。 */
    private plainSearchText(value?: string): string {
        return String(value ?? '')
            .replace(/['’`]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    private pickBestAlternativeMusicItem(
        sourceMusic: IMusic.IMusicItem,
        candidates: IMusic.IMusicItem[],
    ): IMusic.IMusicItem | null {
        const sourceTitle = this.normalizeCompareText(sourceMusic.title);
        if (!sourceTitle) return null;

        let best: { item: IMusic.IMusicItem; score: number } | null = null;
        for (const item of candidates) {
            const score = this.scoreAlternativeMusicItem(sourceMusic, item);
            if (!best || score > best.score) {
                best = { item, score };
            }
        }

        return best && best.score >= 6 ? best.item : null;
    }

    private scoreAlternativeMusicItem(
        sourceMusic: IMusic.IMusicItem,
        candidate: IMusic.IMusicItem,
    ): number {
        if (isUnwantedVariant(sourceMusic.title ?? '', candidate.title ?? '')) return 0;

        const sourceTitle = this.normalizeCompareText(sourceMusic.title);
        const candidateTitle = this.normalizeCompareText(candidate.title);
        if (!sourceTitle || !candidateTitle) return 0;

        if (sourceTitle !== candidateTitle) return 0;
        let score = 6;
        const subtitle = this.normalizeCompareText(this.titleSearchParts(sourceMusic.title).extra);
        if (subtitle) {
            const haystack = this.normalizeCompareText(
                `${candidate.title ?? ''} ${candidate.album ?? ''}`,
            );
            if (haystack.includes(subtitle)) score += 4;
        }

        if (isUnwantedVariant('', candidate.album ?? '')) return 0;

        const sourceHasArtist = this.splitArtists(sourceMusic.artist).length > 0;
        const candidateHasArtist = this.splitArtists(candidate.artist).length > 0;
        const artistMatched = this.hasArtistOverlap(sourceMusic.artist, candidate.artist);
        // 歌名很短时，歌手对不上就不要硬播。稍长的全名对上了，榜单署名和插件署名经常不是同一套。
        if (sourceHasArtist && candidateHasArtist && !artistMatched && sourceTitle.length < 8) {
            return 0;
        }
        if (artistMatched) score += 3;

        const sourceAlbum = this.normalizeCompareText(sourceMusic.album);
        const candidateAlbum = this.normalizeCompareText(candidate.album);
        if (sourceAlbum && candidateAlbum && sourceAlbum === candidateAlbum) {
            score += 4;
        }

        if (this.durationFarLonger(sourceMusic.duration, candidate.duration)) return 0;

        if (sourceMusic.duration && candidate.duration) {
            const sourceDuration = this.durationSeconds(sourceMusic.duration);
            const candidateDuration = this.durationSeconds(candidate.duration);
            if (sourceDuration && candidateDuration) {
                const diff = Math.abs(sourceDuration - candidateDuration);
                if (diff <= 3) score += 2;
                else if (diff <= 10) score += 1;
            }
        }

        return score;
    }

    private hasArtistOverlap(sourceArtist?: string, candidateArtist?: string): boolean {
        const sourceArtists = this.splitArtists(sourceArtist);
        const candidateArtists = this.splitArtists(candidateArtist);
        if (sourceArtists.length === 0 || candidateArtists.length === 0) return false;

        return sourceArtists.some((source) =>
            candidateArtists.some((candidate) => this.artistNamesClose(source, candidate)),
        );
    }

    private artistNamesClose(left: string, right: string): boolean {
        if (left === right) return true;
        const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
        if (shorter.length < 4 || shorter.length < longer.length * 0.5) return false;
        return longer.includes(shorter);
    }

    private durationSeconds(value?: number): number | null {
        if (!value || !Number.isFinite(value) || value <= 0) return null;
        return value > 10_000 ? value / 1000 : value;
    }

    /** 原曲已经是完整长度时，长出一大截的结果多半是有声书或合集，不能当成同一首。 */
    private durationFarLonger(expected?: number, actual?: number): boolean {
        const source = this.durationSeconds(expected);
        const candidate = this.durationSeconds(actual);
        if (!source || !candidate || source < 90) return false;
        return candidate > source + 45 && candidate > source * 1.25;
    }

    private splitArtists(artist?: string): string[] {
        return String(artist ?? '')
            .split(/\/|、|,|，|;|；|&|＆|\s+feat\.?\s+|\s+ft\.?\s+/i)
            .map((item) => this.normalizeCompareText(item))
            .filter(Boolean);
    }

    private normalizeCompareText(value?: string | null): string {
        return String(value ?? '')
            .toLowerCase()
            .replace(/（[^）]*）|\([^)]*\)|【[^】]*】|\[[^\]]*\]/g, '')
            .replace(/[\s"'`~!@#$%^*_+=|\\:;,.，。！？?、/<>《》“”‘’{}【】()[\]-]/g, '');
    }

    private noticeMissingSource(musicItem: IMusicItemSlim, error?: unknown): void {
        const missing = error instanceof Error && error.message === 'No media source';
        if (!missing || !musicItem.title) return;
        showToast(i18n.t('playback.source_not_found', { title: musicItem.title }) as string, {
            type: 'warn',
        });
    }

    private resetSourceRetryState(): void {
        this.sourceRetryMusicKey = '';
        this.sourceRetryTriedHashes.clear();
    }

    /**
     * 记录实际播放来源，供播放栏展示。
     * 自动换源时额外弹出提示，避免用户误以为播放的是原平台歌曲。
     */
    private markPlaybackSource(
        platform: string,
        originalPlatform?: string,
        notify = true,
        toastKey = 'playback.source_fallback_toast',
    ): void {
        const playingPlugin = pluginManager.getPluginByHash(this.activeSourceHash);
        const platformLabel = playingPlugin
            ? pluginPlatformLabel(playingPlugin)
            : shortPlatformName(platform) || platform;
        const originalPlugin = originalPlatform
            ? pluginManager.getPluginByPlatform(originalPlatform)
            : undefined;
        const originalLabel =
            (originalPlugin && originalPlatform && originalPlugin.platform !== platformLabel
                ? originalPlugin.platform
                : '') ||
            shortPlatformName(originalPlatform) ||
            originalPlatform ||
            '';
        const fallback =
            !!originalPlatform && originalPlatform !== platform && originalLabel !== platformLabel;
        store.set(playbackSourceAtom, {
            platform: platformLabel,
            pluginHash: this.activeSourceHash,
            playbackItem: this.activePlaybackItem ?? undefined,
            fallback,
            originalPlatform: fallback ? originalLabel : undefined,
        });
        if (!fallback || !notify) return;
        const noticeKey = `${originalLabel}\0${platformLabel}`;
        if (this.announcedFallbackLabels.has(noticeKey)) return;
        this.announcedFallbackLabels.add(noticeKey);
        showToast(
            i18n.t(toastKey, {
                original: originalLabel,
                platform: platformLabel,
            }) as string,
            { type: 'warn', duration: 5000 },
        );
    }

    /**
     * 确认当前播放歌曲——更新 atom、持久化、加载歌词。
     * @param fetchLyric 默认 true；元数据更新时传 false 避免重复加载
     */
    private setCurrentMusic(musicItem: IMusic.IMusicItem, fetchLyric = true): void {
        const previous = store.get(currentMusicAtom);
        const artwork =
            musicItem.artwork ||
            (previous && isSameMedia(previous, musicItem) ? previous.artwork : null) ||
            null;
        const next = artwork ? { ...musicItem, artwork } : musicItem;
        const slim = musicItemToSlim(next);
        store.set(currentMusicAtom, slim);
        try {
            syncKV.set('player.currentMusic', slim as IMusic.IMusicItem);
        } catch {
            /* 封面地址跟着精简记录走，完整原始数据仍在曲库里 */
        }
        if (isRadioBrowserMedia(musicItem)) {
            this.lyricManager.reset();
        } else if (fetchLyric) {
            this.lyricManager.fetchLyric(musicItem);
        }
    }

    private resetProgress(): void {
        store.set(progressAtom, { currentTime: 0, duration: Infinity });
        syncKV.remove('player.currentProgress');
        // 新的一首：缓冲记录重新开始，别拿上一首的缓冲尽头比。
        this.lastBufferedEnd = 0;
        this.bufferFrozenAt = 0;
        this.stallReloads = 0;
    }

    private isCurrentMusic(item: IMedia.IMediaBase | null): boolean {
        return isSameMedia(store.get(currentMusicAtom), item);
    }

    /**
     * 尝试使用已下载的本地文件作为音源。
     * @returns 成功时返回 IMediaSourceResult；文件不存在或未下载时返回 null
     */
    private async tryLocalSource(
        musicItem: IMedia.IMediaBase,
        targetQuality?: IMusic.IQualityKey,
    ): Promise<IPlugin.IMediaSourceResult | null> {
        const direct = await this.localFileFor(
            musicItem.platform,
            String(musicItem.id),
            targetQuality,
        );
        if (direct) return direct;

        // 排行榜、歌单和搜索的编号经常和下载时不是同一条，歌名和歌手对得上就播本地文件。
        const downloadedSongs = await musicSheet.listDownloadedMusic();
        const same = downloadedSongs.find(
            (song) => !isSameMedia(song, musicItem) && isSameSong(song, musicItem),
        );
        if (!same) return null;
        return this.localFileFor(same.platform, String(same.id), targetQuality);
    }

    private async localFileFor(
        platform: string,
        id: string,
        targetQuality?: IMusic.IQualityKey,
    ): Promise<IPlugin.IMediaSourceResult | null> {
        const downloaded = downloadManager.isDownloaded({ platform, id });
        if (!downloaded) return null;

        // 指定了目标音质时，仅在音质匹配时使用本地文件
        if (targetQuality && downloaded.quality !== targetQuality) return null;

        // 校验文件是否仍存在（用户可能手动删除）
        const exists = await fsUtil.isFile(downloaded.path);
        if (!exists) {
            // 文件已被外部删除，清理下载记录（不删文件，因为已不存在）
            downloadManager.removeDownload(platform, id, false).catch(() => {});
            return null;
        }

        return {
            // WebView2 禁止页面加载 file:// 资源，桌面端走 asset 协议；
            // 移动端 WebView 的 asset 协议不支持稳定分段 seek，改走本地代理提供 206 Range 流。
            url: await fsUtil.pathToPlayableUrl(downloaded.path),
            quality: downloaded.quality,
        };
    }

    /**
     * 解析音源：若为网易云音乐，优先尝试官方账号音源接口，失败时平滑回退插件
     */
    private async resolveMediaSource(
        musicItem: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
    ): Promise<IResolvedMediaSource | null> {
        if (isRadioBrowserMedia(musicItem)) {
            const station = musicItem as IRadioBrowserMusicItem;
            if (!isSafeRadioRemoteUrl(station.url)) {
                throw new Error('Unsafe radio stream URL');
            }
            return {
                url: station.url,
                isHls: station.radioBrowser?.isHls === true,
                publicOnly: true,
            };
        }

        if (String(musicItem.id).startsWith('official:')) {
            const neteaseId = String(
                musicItem.songId ?? String(musicItem.id).split(':').pop() ?? '',
            );
            if (/^\d+$/.test(neteaseId)) {
                try {
                    const neteaseSource = await neteaseAccount.getMusicUrl(neteaseId, quality);
                    if (neteaseSource?.url) {
                        return {
                            url: neteaseSource.url,
                            quality: neteaseSource.quality,
                            headers: neteaseSource.headers,
                        };
                    }
                } catch {
                    // 未登录或只有试听时，再按歌名去插件里找完整版
                }
            }
            const plugin =
                pluginManager.getPluginByPlatform(musicItem.platform) ??
                this.configuredPlaybackPlugin();
            if (!plugin) return null;
            const found = await this.searchAlternativeMusicItem(musicItem, plugin);
            if (!found || String(found.id).startsWith('official:')) return null;
            musicItem = found;
        }

        if (musicItem.platform === 'wy') {
            try {
                // 非会员的会员曲这里会空返回。限时，避免把后面插件取地址的时间吃掉。
                const neteaseSource = await this.withTimeout(
                    neteaseAccount.getMusicUrl(String(musicItem.id), quality),
                    2500,
                );
                if (neteaseSource?.url) {
                    return {
                        url: neteaseSource.url,
                        quality: neteaseSource.quality,
                        headers: neteaseSource.headers,
                    };
                }
            } catch {
                // 官方音源失败，降级回退到插件
            }
        }

        return pluginManager.adapters.getMediaSource({
            hash: pluginManager.getPluginByPlatform(musicItem.platform)?.hash ?? '',
            musicItem,
            quality,
            qualityOrder: QUALITY_KEYS,
            qualityFallbackOrder: this.getQualityFallbackOrder(),
        });
    }

    private rememberSessionOnLeave(): void {
        const persist = () => {
            const progress = store.get(progressAtom);
            if (Number.isFinite(progress.currentTime)) {
                syncKV.set('player.currentProgress', progress.currentTime);
            }
            syncKV.set('player.volume', store.get(volumeAtom));
            syncKV.set('player.speed', store.get(speedAtom));
            syncKV.set('player.repeatMode', store.get(repeatModeAtom));
            this.playQueue.flush();
        };
        window.addEventListener('pagehide', persist);
        window.addEventListener('beforeunload', persist);
    }

    /** 获取音质回退策略，'skip' 降级为 'lower' */
    private getQualityFallbackOrder(): 'higher' | 'lower' {
        const config = appConfig.getConfigByKey('playMusic.whenQualityMissing');
        return config === 'higher' ? 'higher' : 'lower';
    }
}

// ─── 单例导出 ───

const trackPlayer = new TrackPlayer();
export default trackPlayer;
