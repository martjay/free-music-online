/**
 * AudioController — IAudioController 接口 + WebAudioController 实现
 *
 * 底层音频播放抽象，面向接口编程。
 * 当前实现：WebAudioController（HTMLAudioElement + HLS）
 * 未来扩展：MpvAudioController 等
 */
import EventEmitter from 'eventemitter3';
import Hls from 'hls.js';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import { PlayerState, ErrorReason } from '@common/constant';
import requestForwarder from '@infra/requestForwarder/renderer';
import { syncKV } from '@renderer/common/kvStore';
import type { IResolvedMediaSource } from './types';
import {
    setMediaSessionMetadata,
    setMediaSessionPlaybackState,
    setMediaSessionPosition,
} from './mediaSession';

// ─── 事件类型 ───

export interface IAudioControllerEvents {
    /** 播放状态变化 */
    stateChange: (state: PlayerState) => void;
    /** 播放进度更新 */
    timeUpdate: (progress: { currentTime: number; duration: number }) => void;
    /** 播放结束 */
    ended: () => void;
    /** 播放错误 */
    error: (reason: ErrorReason, detail?: any) => void;
    /** 缓冲卡住，进度没有继续往前 */
    waiting: () => void;
    /** 音量变化 */
    volumeChange: (volume: number) => void;
    /** 速度变化 */
    speedChange: (speed: number) => void;
}

// ─── 接口定义 ───

/** 音频控制器接口 — 所有实现必须遵守 */
export interface IAudioController extends EventEmitter<IAudioControllerEvents> {
    /** 预准备（设置 MediaSession metadata，清空旧音源） */
    prepareTrack(musicItem: IMusicItemSlim): void;
    /** 设置音源并可选自动播放 */
    setTrackSource(source: IResolvedMediaSource, musicItem: IMusic.IMusicItem): void;
    play(): void;
    pause(retainState?: boolean): void;
    seekTo(seconds: number): void;
    reset(): void;
    destroy(): void;

    setVolume(volume: number): void;
    setSpeed(speed: number): void;
    setSinkId(deviceId: string): Promise<void>;
    /** 等待当前音源的真实时长。超时或还不知道时长时返回 null。 */
    waitForDuration(timeoutMs: number): Promise<number | null>;

    readonly playerState: PlayerState;
    readonly hasSource: boolean;
    readonly hasUsableSource: boolean;
    /** 用户已经要求暂停，或元素本身已停下。用来避免状态滞后时把暂停又当成播放。 */
    readonly isHeldPaused: boolean;
    /** 元素时钟。进度事件晚到时，用它判断是不是已经在出声。 */
    readonly currentTime: number;
    /** 已经开始出声，或已经缓冲到可以出声。这时不要再当成失败换源。 */
    readonly isOutputStarted: boolean;
    /** 元素还没暂停，但缓冲已经不够继续出声。 */
    readonly isWaitingForData: boolean;
    /** 元素正在向服务器要数据，却一直没有新数据进来。它自己下载够时会回到空闲。 */
    readonly isStarvingNetwork: boolean;
    /** 已缓冲到的时间点。流断掉时这个数字不再往前。 */
    readonly bufferedEnd: number;
    /** 同一地址重新拉流，并从断掉的位置继续。相当于用户点暂停再点播放。 */
    reloadKeepingPlace(): void;
}

// ─── WebAudioController 实现 ───

class WebAudioController extends EventEmitter<IAudioControllerEvents> implements IAudioController {
    private audio: HTMLAudioElement;
    private hls: Hls | null = null;
    private _playerState: PlayerState = PlayerState.None;
    private _sourceId = 0; // fetch 竞态守卫
    private _currentBlobUrl: string | null = null; // 追踪 blob URL 防止内存泄漏
    private pendingHlsPlay = false;
    /** 暂停之后，迟到的 play() 不能再把声音拉起来。 */
    private holdPause = false;
    /** 换源时的暂停只停声音，播放状态留给外面的缓冲显示。 */
    private retainStateOnPause = false;
    private playGeneration = 0;
    /** pause() 拆掉输出前记下的进度，下次 play() 再放回去。 */
    private parkedTime: number | null = null;
    /** 用户选择的音量和倍速。换音源时播放器可能把它们复位，不能写回设置。 */
    private intendedVolume = 1;
    private intendedSpeed = 1;
    /** load() 会把元素时钟清掉，界面要继续用暂停前的时长。 */
    private lastKnownDuration = Number.NaN;
    private lastPositionPostedAt = 0;
    /** 连续几次自己恢复仍被立刻停掉，就交给用户点播放。 */
    private unexpectedPauseBurst = 0;
    /** 这一首已经按自然结束处理过，避免 ended 和进度同时触发切歌。 */
    private endedSourceId = -1;
    /** 只有 play() 之后才承认结束，避免换地址时旧的 ended 把新歌立刻切走。 */
    private armedSourceId = -1;
    /** 刚开始播的一瞬间，元素可能还留着上一首的结束状态。 */
    private ignoreEndUntil = 0;

    get playerState(): PlayerState {
        return this._playerState;
    }

    get hasSource(): boolean {
        return !!this.audio.src && this.audio.src !== location.href;
    }

    /** 地址还在，但上次加载已经失败。这种地址再点播放不会出声。 */
    get hasUsableSource(): boolean {
        return this.hasSource && this.audio.error == null;
    }

    get isHeldPaused(): boolean {
        return this.holdPause || !this.hasSource || this.audio.paused;
    }

    get currentTime(): number {
        // 暂停时元素时钟会被 load() 清掉，对外仍报暂停前的位置。
        if (this.holdPause && this.parkedTime != null && Number.isFinite(this.parkedTime)) {
            return this.parkedTime;
        }
        const time = this.audio.currentTime;
        return Number.isFinite(time) ? time : 0;
    }

    get isOutputStarted(): boolean {
        if (!this.hasSource || this.audio.paused || this.audio.ended || this.audio.error) {
            return false;
        }
        return (
            this.currentTime > 0.05 || this.audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
        );
    }

    get isWaitingForData(): boolean {
        if (this.holdPause || !this.hasSource || this.audio.paused || this.audio.ended) {
            return false;
        }
        if (this.audio.error) return false;
        return this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
    }

    get isStarvingNetwork(): boolean {
        if (this.holdPause || !this.hasSource || this.audio.paused || this.audio.ended) {
            return false;
        }
        if (this.audio.error) return false;
        return this.audio.networkState === HTMLMediaElement.NETWORK_LOADING;
    }

    get bufferedEnd(): number {
        try {
            const buffered = this.audio.buffered;
            if (!buffered.length) return 0;
            const end = buffered.end(buffered.length - 1);
            return Number.isFinite(end) ? end : 0;
        } catch {
            return 0;
        }
    }

    constructor() {
        super();
        const savedVolume = syncKV.get('player.volume');
        const savedSpeed = syncKV.get('player.speed');
        this.intendedVolume =
            typeof savedVolume === 'number' ? Math.max(0, Math.min(1, savedVolume)) : 1;
        this.intendedSpeed =
            typeof savedSpeed === 'number' ? Math.max(0.25, Math.min(4, savedSpeed)) : 1;
        this.audio = new Audio();
        this.audio.preload = 'auto';
        this.audio.controls = false;
        this.audio.volume = this.intendedVolume;
        this.audio.defaultPlaybackRate = this.intendedSpeed;
        this.audio.playbackRate = this.intendedSpeed;
        this.bindEvents();
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState !== 'visible') return;
            this.unexpectedPauseBurst = 0;
            this.recoverUnexpectedPause();
        });
    }

    prepareTrack(musicItem: IMusicItemSlim): void {
        setMediaSessionMetadata({
            title: musicItem.title,
            artist: musicItem.artist,
            album: musicItem.album ?? undefined,
            artwork: musicItem.artwork ? [{ src: musicItem.artwork }] : undefined,
        });
        this.parkedTime = null;
        this.holdPause = true;
        this.playGeneration += 1;
        this.pendingHlsPlay = false;
        this.audio.pause();
        this.audio.muted = true;
        this.setPlayerState(PlayerState.None);
        this.destroyHls();
        this.revokeBlobUrl();
        this._sourceId++;
        this.armedSourceId = -1;
        this.audio.src = '';
        this.audio.removeAttribute('src');
        this.audio.volume = this.intendedVolume;
        this.audio.playbackRate = this.intendedSpeed;
        setMediaSessionPlaybackState('none');
    }

    setTrackSource(source: IResolvedMediaSource, _musicItem: IMusic.IMusicItem): void {
        this.destroyHls();
        this.revokeBlobUrl();
        this.pendingHlsPlay = false;
        this.armedSourceId = -1;
        const sourceId = ++this._sourceId;

        // 从 URL 的 userinfo 部分提取 Basic Auth（如 http://user:pass@host/...）
        const { cleanUrl: url, authHeader } = this.extractBasicAuth(source.url!);
        let headers = this.buildHeaders(source);
        if (authHeader) {
            if (!headers) headers = {};
            headers['Authorization'] = authHeader;
        }

        // HLS 支持
        if (this.isHls(source)) {
            if (Hls.isSupported()) {
                this.initHls(() => {
                    if (this._sourceId !== sourceId || !this.pendingHlsPlay) return;
                    this.audio.play().catch(() => {});
                });
                if (headers) {
                    // HLS 请求由 hls.js 直连；相对分片必须保持原始清单 URL 作为解析基址。
                    this.hls!.config.xhrSetup = (xhr: XMLHttpRequest) => {
                        for (const [key, value] of Object.entries(headers)) {
                            xhr.setRequestHeader(key, value);
                        }
                    };
                }
                this.hls!.loadSource(url);
                this.applyPlaybackPrefs();
            } else {
                this.emit('error', ErrorReason.UnsupportedResource);
            }
            return;
        }

        // 远程非 HLS：通过代理服务器播放，代理负责附加 headers 和跟随重定向。
        if (requestForwarder.isProxyRequired(url)) {
            const proxyUrl = requestForwarder.buildProxyUrl(
                url,
                headers ?? undefined,
                source.publicOnly === true,
            );
            if (proxyUrl !== url) {
                this.audio.src = proxyUrl;
                this.applyPlaybackPrefs();
                return;
            }

            if (!headers) {
                this.audio.src = url;
                this.applyPlaybackPrefs();
                return;
            }

            // 代理不可用且需要 headers 时，降级到 fetch。
            fetch(url, { method: 'GET', headers })
                .then((res) => res.blob())
                .then((blob) => {
                    // 竞态守卫：fetch 期间可能已切歌
                    if (this._sourceId !== sourceId) return;
                    this._currentBlobUrl = URL.createObjectURL(blob);
                    this.audio.src = this._currentBlobUrl;
                    this.applyPlaybackPrefs();
                })
                .catch((err) => {
                    if (this._sourceId !== sourceId) return;
                    this.emit('error', ErrorReason.EmptyResource, err);
                });
            return;
        }

        this.audio.src = url;
        this.applyPlaybackPrefs();
    }

    private applyPlaybackPrefs(): void {
        this.audio.volume = this.intendedVolume;
        this.audio.playbackRate = this.intendedSpeed;
    }

    play(): void {
        this.holdPause = false;
        this.retainStateOnPause = false;
        this.unexpectedPauseBurst = 0;
        this.armedSourceId = this._sourceId;
        this.ignoreEndUntil = Date.now() + 400;
        if (this.audio.ended) {
            try {
                this.audio.currentTime = 0;
            } catch {
                /* 有的系统要等新的地址装上才能把结束状态清掉 */
            }
        }
        const generation = ++this.playGeneration;
        const parked = this.parkedTime;
        this.parkedTime = null;
        this.audio.muted = false;
        if (this.hls) {
            this.pendingHlsPlay = true;
            this.hls.startLoad(parked ?? -1);
        }
        if (!this.hasSource) return;
        if (parked != null) {
            const restore = () => {
                if (generation !== this.playGeneration || this.holdPause) return;
                try {
                    this.audio.currentTime = parked;
                } catch {
                    /* 元数据还没到时，等下一次 loadedmetadata */
                }
            };
            if (this.audio.readyState >= HTMLMediaElement.HAVE_METADATA) restore();
            else this.audio.addEventListener('loadedmetadata', restore, { once: true });
        }
        this.audio
            .play()
            .then(() => {
                if (generation !== this.playGeneration || this.holdPause) {
                    this.audio.pause();
                    this.audio.muted = true;
                }
            })
            .catch(() => {});
    }

    pause(retainState = false): void {
        this.retainStateOnPause = retainState;
        this.holdPause = true;
        this.playGeneration += 1;
        this.pendingHlsPlay = false;
        const time = this.audio.currentTime;
        if (Number.isFinite(time) && time > 0.05) this.parkedTime = time;
        const duration = this.audio.duration;
        if (Number.isFinite(duration) && duration > 0) this.lastKnownDuration = duration;
        this.audio.pause();
        this.audio.muted = true;
        if (this.hls) {
            this.hls.stopLoad();
        } else if (this.hasSource) {
            // WebView2 里 pause() 之后旧的输出有时还在响。重新装载会把那一路拆掉。
            try {
                this.audio.load();
            } catch {
                /* 个别环境不允许重复 load */
            }
        }
        if (!retainState && (this.hasSource || this.hls)) {
            this.setPlayerState(PlayerState.Paused);
        } else if (retainState) {
            // 外面把界面设成缓冲时，内部状态也要跟着变。否则后面的 playing 会被当成重复状态丢掉。
            this.setPlayerState(PlayerState.Buffering);
        }
        // load() 会把 currentTime 打回 0，并再发一次 timeupdate。界面仍停在刚才的位置。
        this.emitFrozenProgress();
    }

    /** 流还挂着但不再出声。拆掉这次请求，用原地址从当前位置再拉一次。 */
    reloadKeepingPlace(): void {
        if (this.holdPause || !this.hasSource || this.audio.ended) return;
        const time = this.audio.currentTime;
        if (Number.isFinite(time) && time > 0.05) this.parkedTime = time;
        const duration = this.audio.duration;
        if (Number.isFinite(duration) && duration > 0) this.lastKnownDuration = duration;
        this.holdPause = true;
        this.retainStateOnPause = true;
        try {
            this.audio.load();
        } catch {
            /* 个别环境不允许重复 load */
        }
        this.setPlayerState(PlayerState.Buffering);
        this.play();
    }

    seekTo(seconds: number): void {
        if (!isFinite(seconds)) return;
        const duration = this.knownDuration();
        const target =
            duration != null ? Math.min(Math.max(0, seconds), duration) : Math.max(0, seconds);
        if (this.holdPause) {
            this.parkedTime = target;
            this.emitFrozenProgress();
        }
        if (this.hasSource) {
            try {
                this.audio.currentTime = target;
            } catch {
                /* 暂停后正在重新装载，元数据还没回来 */
            }
        }
    }

    setVolume(volume: number): void {
        this.intendedVolume = Math.max(0, Math.min(1, volume));
        this.audio.volume = this.intendedVolume;
    }

    setSpeed(speed: number): void {
        this.intendedSpeed = speed;
        this.audio.defaultPlaybackRate = speed;
        this.audio.playbackRate = speed;
    }

    setSinkId(deviceId: string): Promise<void> {
        return (this.audio as any).setSinkId(deviceId);
    }

    waitForDuration(timeoutMs: number): Promise<number | null> {
        const sourceId = this._sourceId;
        const read = (): number | null => {
            if (this._sourceId !== sourceId) return null;
            const duration = this.audio.duration;
            if (!Number.isFinite(duration) || duration <= 0) return null;
            return duration;
        };
        const ready = read();
        if (ready !== null) return Promise.resolve(ready);

        return new Promise((resolve) => {
            let settled = false;
            const finish = (value: number | null) => {
                if (settled) return;
                settled = true;
                window.clearTimeout(timer);
                this.audio.removeEventListener('loadedmetadata', onReady);
                this.audio.removeEventListener('durationchange', onReady);
                this.audio.removeEventListener('error', onError);
                resolve(this._sourceId === sourceId ? value : null);
            };
            const onReady = () => {
                const duration = read();
                if (duration !== null) finish(duration);
            };
            const onError = () => finish(null);
            const timer = window.setTimeout(() => finish(read()), timeoutMs);
            this.audio.addEventListener('loadedmetadata', onReady);
            this.audio.addEventListener('durationchange', onReady);
            this.audio.addEventListener('error', onError);
        });
    }

    reset(): void {
        this.setPlayerState(PlayerState.None);
        this.pendingHlsPlay = false;
        this.destroyHls();
        this.revokeBlobUrl();
        this.audio.src = '';
        this.audio.removeAttribute('src');
        setMediaSessionMetadata(null);
        setMediaSessionPlaybackState('none');
    }

    destroy(): void {
        this.destroyHls();
        this.reset();
        this.removeAllListeners();
    }

    // ─── Private Methods ───

    private bindEvents(): void {
        this.audio.onloadedmetadata = () => {
            this.applyPlaybackPrefs();
        };

        this.audio.onwaiting = () => {
            this.emit('waiting');
        };

        this.audio.onstalled = () => {
            this.emit('waiting');
        };

        this.audio.onplaying = () => {
            if (this.holdPause) {
                this.audio.pause();
                this.audio.muted = true;
                return;
            }
            this.unexpectedPauseBurst = 0;
            this.pendingHlsPlay = false;
            this.setPlayerState(PlayerState.Playing);
            setMediaSessionPlaybackState('playing');
        };

        this.audio.onpause = () => {
            if (this.retainStateOnPause) return;
            // 用户点的暂停已经把 holdPause 设上。没设上的是窗口被挡住或系统把元素停掉。
            if (
                !this.holdPause &&
                !this.audio.ended &&
                this.audio.error == null &&
                this.hasSource
            ) {
                if (this.atNaturalEnd()) {
                    this.finishNaturally();
                    return;
                }
                this.recoverUnexpectedPause();
                return;
            }
            if (!this.holdPause && this.audio.ended) {
                this.finishNaturally();
                return;
            }
            this.setPlayerState(PlayerState.Paused);
            setMediaSessionPlaybackState('paused');
        };

        this.audio.onerror = (event) => {
            if (this.holdPause) return;
            const code = this.audio.error?.code ?? 0;
            // 换地址时旧请求会被中止，这个错误不属于当前这首歌。
            if (!this.hasSource || code === MediaError.MEDIA_ERR_ABORTED) return;
            // 已经听得到就别拆掉。真停住后由卡顿检查再换源。
            if (this.currentTime > 0.05 && !this.audio.paused) return;
            this.setPlayerState(PlayerState.Paused);
            this.emit('error', ErrorReason.EmptyResource, event);
        };

        this.audio.ontimeupdate = () => {
            const rawDuration = this.audio.duration;
            if (Number.isFinite(rawDuration) && rawDuration > 0) {
                this.lastKnownDuration = rawDuration;
            }
            if (this.holdPause) {
                this.emitFrozenProgress();
                return;
            }
            const duration = this.knownDuration() ?? rawDuration;
            const currentTime = this.audio.currentTime;
            this.emit('timeUpdate', { currentTime, duration });
            this.postMediaPosition(currentTime, duration);
            this.finishNaturally();
        };

        this.audio.onended = () => {
            this.finishNaturally();
        };

        this.audio.onvolumechange = () => {
            if (Math.abs(this.audio.volume - this.intendedVolume) > 0.001) {
                this.audio.volume = this.intendedVolume;
                return;
            }
            this.emit('volumeChange', this.audio.volume);
        };

        this.audio.onratechange = () => {
            if (Math.abs(this.audio.playbackRate - this.intendedSpeed) > 0.001) {
                this.audio.playbackRate = this.intendedSpeed;
                return;
            }
            this.emit('speedChange', this.audio.playbackRate);
        };
    }

    /** 播放到结尾。安卓经常不发 ended，进度走到时长末尾也要切到下一首。 */
    private atNaturalEnd(): boolean {
        const duration = this.audio.duration;
        if (!Number.isFinite(duration) || duration < 1) return false;
        return this.audio.currentTime >= duration - 0.8;
    }

    private finishNaturally(): void {
        if (this.holdPause || !this.hasSource || Date.now() < this.ignoreEndUntil) return;
        if (this.armedSourceId !== this._sourceId || this.endedSourceId === this._sourceId) return;
        if (!this.audio.ended && !this.atNaturalEnd()) return;
        this.endedSourceId = this._sourceId;
        this.setPlayerState(PlayerState.Paused);
        this.emit('ended');
    }

    /** 元素自己停了，而且用户没有点暂停。试着把声音拉回来。 */
    private recoverUnexpectedPause(): void {
        if (this.holdPause || this.retainStateOnPause || !this.hasSource) return;
        if (this.audio.ended || this.audio.error) return;
        if (!this.audio.paused) return;
        if (this.atNaturalEnd()) {
            this.finishNaturally();
            return;
        }
        if (this.unexpectedPauseBurst >= 3) {
            this.setPlayerState(PlayerState.Paused);
            setMediaSessionPlaybackState('paused');
            return;
        }
        this.unexpectedPauseBurst += 1;
        window.setTimeout(() => {
            if (this.holdPause || this.retainStateOnPause || !this.hasSource) return;
            if (this.audio.ended || this.audio.error || !this.audio.paused) return;
            void this.audio.play().catch(() => {
                if (this.holdPause) return;
                this.setPlayerState(PlayerState.Paused);
                setMediaSessionPlaybackState('paused');
            });
        }, 0);
    }

    private knownDuration(): number | null {
        if (Number.isFinite(this.lastKnownDuration) && this.lastKnownDuration > 0) {
            return this.lastKnownDuration;
        }
        const duration = this.audio.duration;
        if (Number.isFinite(duration) && duration > 0) return duration;
        return null;
    }

    /** 暂停后 load() 会把元素进度清零。界面继续显示暂停前的位置。 */
    private emitFrozenProgress(): void {
        const currentTime =
            this.parkedTime != null && Number.isFinite(this.parkedTime)
                ? this.parkedTime
                : this.audio.currentTime;
        this.emit('timeUpdate', {
            currentTime,
            duration: this.knownDuration() ?? this.audio.duration,
        });
    }

    private postMediaPosition(position: number, duration: number): void {
        const now = Date.now();
        if (now - this.lastPositionPostedAt < 1000) return;
        this.lastPositionPostedAt = now;
        setMediaSessionPosition(position, duration, this.audio.playbackRate);
    }

    private setPlayerState(state: PlayerState): void {
        if (this.holdPause && state === PlayerState.Playing) return;
        if (this._playerState !== state) {
            this._playerState = state;
            this.emit('stateChange', state);
        }
    }

    // ─── HLS ───

    private initHls(onReady?: () => void): void {
        this.destroyHls();
        this.hls = new Hls();
        this.hls.attachMedia(this.audio);

        if (onReady) {
            this.hls.once(Hls.Events.MANIFEST_PARSED, onReady);
        }

        this.hls.on(Hls.Events.ERROR, (_event: any, data: any) => {
            if (data.fatal && !this.holdPause) {
                this.emit('error', ErrorReason.EmptyResource, data);
            }
        });
    }

    private destroyHls(): void {
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
    }

    private isHls(source: IResolvedMediaSource): boolean {
        if (source.isHls === true) return true;
        const url = source.url ?? '';
        try {
            const pathname = new URL(url).pathname;
            return pathname.endsWith('.m3u8');
        } catch {
            return url.includes('.m3u8');
        }
    }

    private revokeBlobUrl(): void {
        if (this._currentBlobUrl) {
            URL.revokeObjectURL(this._currentBlobUrl);
            this._currentBlobUrl = null;
        }
    }

    /** 从 URL 的 userinfo 部分提取 Basic Auth 凭证 */
    private extractBasicAuth(url: string): { cleanUrl: string; authHeader?: string } {
        try {
            const parsed = new URL(url);
            if (parsed.username) {
                const auth =
                    'Basic ' +
                    btoa(
                        decodeURIComponent(parsed.username) +
                            ':' +
                            decodeURIComponent(parsed.password),
                    );
                parsed.username = '';
                parsed.password = '';
                return { cleanUrl: parsed.href, authHeader: auth };
            }
        } catch {
            /* not a valid URL, skip */
        }
        return { cleanUrl: url };
    }

    private buildHeaders(source: IResolvedMediaSource): Record<string, string> | null {
        const headers: Record<string, string> = {};
        if (source.headers) {
            Object.assign(headers, source.headers);
        }
        if (source.userAgent) {
            headers['User-Agent'] = source.userAgent;
        }
        return Object.keys(headers).length > 0 ? headers : null;
    }
}

// ─── 工厂模式 ───

export type AudioControllerFactory = () => IAudioController;

const controllerFactories: Record<string, AudioControllerFactory> = {
    'web-audio': () => new WebAudioController(),
    // 未来：
    // 'mpv': () => new MpvAudioController(),
};

export function createAudioController(type = 'web-audio'): IAudioController {
    const factory = controllerFactories[type];
    if (!factory) throw new Error(`Unknown audio controller: ${type}`);
    return factory();
}
