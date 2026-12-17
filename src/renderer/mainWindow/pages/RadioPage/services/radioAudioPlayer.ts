/**
 * RadioAudioPlayer — 独立电台音频播放服务
 *
 * 与主音乐播放器（trackPlayer / playQueue）彻底隔离：
 * 1. 独立维护 HTMLAudioElement 与 Hls.js 音频实例；
 * 2. 电台播放不写入主音乐队列，不改变 currentMusicAtom；
 * 3. 电台播放时若音乐正在播放则自动暂停音乐，避免声音重叠；
 * 4. 退出电台页面时立即停止音频流播放，彻底释放资源。
 */
import Hls from 'hls.js';
import { atom, getDefaultStore, useAtomValue, type PrimitiveAtom } from 'jotai';
import { isMobileApp } from '@common/runtimePlatform';
import { compositeKey } from '@common/mediaKey';
import type { IRadioBrowserMusicItem } from '@common/radioBrowser';
import { isSafeRadioRemoteUrl } from '@common/radioBrowser';
import requestForwarder from '@infra/requestForwarder/renderer';
import {
    getRadioProxySpec,
    isRadioProxyRouteBroken,
    setRadioProxyRouteBroken,
} from '@infra/radioBrowser/proxy';
import i18n from '@infra/i18n/renderer';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { playerStateAtom, store as musicStore } from '@renderer/mainWindow/core/trackPlayer/store';
import { PlayerState } from '@common/constant';
import { addToRadioHistory } from './radioHistory';

export type RadioPlaybackState = 'idle' | 'buffering' | 'playing' | 'paused' | 'error';
export type RadioPlayError =
    | 'network'
    | 'decode'
    | 'unsupported'
    | 'blocked'
    | 'unsafe'
    | 'proxy'
    | 'proxy_direct';

const store = getDefaultStore();

const savedVolume = (() => {
    try {
        const v = localStorage.getItem('radio.volume');
        return v != null ? Number(v) : 1;
    } catch {
        return 1;
    }
})();

export const radioCurrentStationAtom: PrimitiveAtom<IRadioBrowserMusicItem | null> = atom(
    null as IRadioBrowserMusicItem | null,
);
export const radioPlaybackStateAtom: PrimitiveAtom<RadioPlaybackState> = atom(
    'idle' as RadioPlaybackState,
);
export const radioPlaybackErrorAtom: PrimitiveAtom<RadioPlayError | null> = atom(
    null as RadioPlayError | null,
);
export const radioVolumeAtom: PrimitiveAtom<number> = atom(isNaN(savedVolume) ? 1 : savedVolume);
export const radioPlaylistAtom: PrimitiveAtom<IRadioBrowserMusicItem[]> = atom(
    [] as IRadioBrowserMusicItem[],
);

export function useRadioCurrentStation(): IRadioBrowserMusicItem | null {
    return useAtomValue(radioCurrentStationAtom);
}

export function useRadioPlaybackState(): RadioPlaybackState {
    return useAtomValue(radioPlaybackStateAtom);
}

export function useRadioPlaybackError(): RadioPlayError | null {
    return useAtomValue(radioPlaybackErrorAtom);
}

export function useRadioVolume(): number {
    return useAtomValue(radioVolumeAtom);
}

class RadioAudioPlayer {
    private audio: HTMLAudioElement;
    private hls: Hls | null = null;
    private loadSessionId = 0;
    private reconnects = 0;
    private reconnectTimer = 0;
    private switching = false;
    private lastSpec = 'direct';
    private directFallback = false;
    private sawProxyFailure = false;
    private proxyRetryPending = false;
    private hlsNetErrors = 0;
    private notices = new Set<string>();
    private audioContext: AudioContext | null = null;
    private mediaSource: MediaElementAudioSourceNode | null = null;
    private outputGain: GainNode | null = null;
    private afterStop: (() => void) | null = null;

    constructor() {
        this.audio = new Audio();
        this.audio.preload = 'none';
        this.audio.volume = store.get(radioVolumeAtom);

        this.audio.onwaiting = () => {
            if (this.audio.src) {
                store.set(radioPlaybackStateAtom, 'buffering');
            }
        };

        this.audio.onplaying = () => {
            this.noteRouteHealthy();
            store.set(radioPlaybackErrorAtom, null);
            store.set(radioPlaybackStateAtom, 'playing');
            const station = store.get(radioCurrentStationAtom);
            if (station) {
                addToRadioHistory(station).catch(() => {});
            }
        };

        this.audio.onpause = () => {
            if (store.get(radioPlaybackStateAtom) === 'playing') {
                store.set(radioPlaybackStateAtom, 'paused');
            }
        };

        this.audio.onerror = () => {
            if (this.switching) return;
            if (this.audio.src && store.get(radioPlaybackStateAtom) !== 'idle') {
                this.scheduleReconnect();
            }
        };

        // 直播流经常在播完当前连接后触发 ended，需要重新接上，否则过一会儿就没声音。
        this.audio.onended = () => {
            if (this.switching || store.get(radioPlaybackStateAtom) === 'idle') return;
            this.scheduleReconnect();
        };
    }

    async play(station: IRadioBrowserMusicItem, options?: { reconnect?: boolean }): Promise<void> {
        if (!isSafeRadioRemoteUrl(station.url)) {
            store.set(radioPlaybackErrorAtom, 'unsafe');
            store.set(radioPlaybackStateAtom, 'error');
            throw new Error('Unsafe radio stream URL');
        }

        if (!options?.reconnect) {
            this.reconnects = 0;
            this.directFallback = false;
            this.sawProxyFailure = false;
            this.notices.clear();
        }
        this.proxyRetryPending = false;
        this.hlsNetErrors = 0;

        const sessionId = ++this.loadSessionId;
        window.clearTimeout(this.reconnectTimer);
        this.switching = true;
        this.destroyHls();
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.switching = false;

        // 隔离：开始播放电台时，若音乐播放器正在播放音乐，则将其暂停
        if (musicStore.get(playerStateAtom) === PlayerState.Playing) {
            trackPlayer.pause();
        }

        const previous = store.get(radioCurrentStationAtom);
        store.set(radioCurrentStationAtom, station);
        store.set(radioPlaybackStateAtom, 'buffering');
        if (!previous || previous.id !== station.id) {
            store.set(radioPlaybackErrorAtom, null);
        }

        const rawUrl = station.url;
        const hlsStream = this.isHls(rawUrl, station);
        const proxySpec = this.resolveSpec(station);
        this.lastSpec = proxySpec;

        // 安卓系统播放器能直接播 m3u8。hls.js 的 Worker 在这个 WebView 里经常起不来。
        if (hlsStream && isMobileApp()) {
            this.prepareCrossOrigin(rawUrl);
            this.audio.src = rawUrl;
            try {
                await this.audio.play();
                if (this.loadSessionId === sessionId) {
                    store.set(radioPlaybackErrorAtom, null);
                    store.set(radioPlaybackStateAtom, 'playing');
                }
            } catch (err) {
                if (this.loadSessionId === sessionId) {
                    this.scheduleReconnect(err);
                    throw err;
                }
            }
            return;
        }

        if (hlsStream && Hls.isSupported()) {
            this.hls = new Hls({
                enableWorker: true,
                liveDurationInfinity: true,
                manifestLoadingMaxRetry: 4,
                levelLoadingMaxRetry: 4,
                fragLoadingMaxRetry: 6,
                xhrSetup: (xhr, url) => {
                    if (isLocalForwarderUrl(url)) return;
                    const proxied = radioPlaybackUrl(url, proxySpec);
                    if (proxied !== url) xhr.open('GET', proxied, true);
                },
            });
            this.hls.attachMedia(this.audio);
            this.hls.once(Hls.Events.MANIFEST_PARSED, () => {
                if (this.loadSessionId !== sessionId) return;
                this.audio.play().catch((err: unknown) => {
                    if (this.loadSessionId === sessionId) {
                        this.scheduleReconnect(err);
                    }
                });
            });
            this.hls.on(Hls.Events.ERROR, (_evt, data) => {
                if (this.loadSessionId !== sessionId || !data.fatal) return;
                if (
                    data.type === Hls.ErrorTypes.NETWORK_ERROR &&
                    this.hlsNetErrors < 1 &&
                    proxySpec !== 'direct'
                ) {
                    this.hlsNetErrors += 1;
                    this.reconnects = 1;
                    this.sawProxyFailure = true;
                    this.notice('retry', 'radio.proxy_retry', 'warn');
                    store.set(radioPlaybackErrorAtom, 'proxy');
                    store.set(radioPlaybackStateAtom, 'buffering');
                    this.hls?.startLoad();
                    return;
                }
                if (data.type === Hls.ErrorTypes.MEDIA_ERROR && proxySpec === 'direct') {
                    this.hls?.recoverMediaError();
                    return;
                }
                this.scheduleReconnect();
            });
            this.hls.loadSource(radioPlaybackUrl(rawUrl, proxySpec));
            return;
        }

        const finalUrl = radioPlaybackUrl(rawUrl, proxySpec);

        this.prepareCrossOrigin(finalUrl);
        this.audio.src = finalUrl;
        try {
            await this.audio.play();
            if (this.loadSessionId === sessionId) {
                store.set(radioPlaybackErrorAtom, null);
                store.set(radioPlaybackStateAtom, 'playing');
            }
        } catch (err) {
            if (this.loadSessionId === sessionId) {
                this.scheduleReconnect(err);
                throw err;
            }
        }
    }

    pause(): void {
        this.audio.pause();
        store.set(radioPlaybackStateAtom, 'paused');
    }

    resume(): void {
        if (this.audio.src || this.hls) {
            // 播放电台时若音乐正在播放则暂停音乐
            if (musicStore.get(playerStateAtom) === PlayerState.Playing) {
                trackPlayer.pause();
            }
            this.audio.play().catch((err: unknown) => {
                store.set(radioPlaybackErrorAtom, describePlayError(err, this.audio));
                store.set(radioPlaybackStateAtom, 'error');
            });
        }
    }

    togglePlayPause(): void {
        const state = store.get(radioPlaybackStateAtom);
        if (state === 'playing' || state === 'buffering') {
            this.pause();
        } else if (state === 'paused') {
            this.resume();
        } else {
            const station = store.get(radioCurrentStationAtom) ?? store.get(radioPlaylistAtom)[0];
            if (station) {
                this.play(station).catch(() => {});
            }
        }
    }

    setPlaylist(stations: IRadioBrowserMusicItem[]): void {
        store.set(radioPlaylistAtom, stations);
    }

    skip(direction: -1 | 1): void {
        const list = store.get(radioPlaylistAtom);
        if (list.length === 0) return;
        const current = store.get(radioCurrentStationAtom);
        const currentKey = current ? compositeKey(current.platform, String(current.id)) : null;
        const index = currentKey
            ? list.findIndex((item) => compositeKey(item.platform, String(item.id)) === currentKey)
            : -1;
        const next = list[(index + direction + list.length) % list.length] ?? list[0];
        void this.play(next);
    }

    /** 退出电台或停止播放：立即释放音频和 Hls 资源并重置状态 */
    stop(): void {
        this.afterStop?.();
        this.loadSessionId++;
        this.reconnects = 0;
        window.clearTimeout(this.reconnectTimer);
        this.destroyHls();
        this.audio.pause();
        this.audio.removeAttribute('src');
        this.audio.load();
        store.set(radioPlaybackStateAtom, 'idle');
        store.set(radioPlaybackErrorAtom, null);
        store.set(radioCurrentStationAtom, null);
    }

    setVolume(volume: number): void {
        const clamped = Math.max(0, Math.min(1, volume));
        if (this.outputGain) {
            this.outputGain.gain.value = clamped;
            this.audio.volume = 1;
        } else {
            this.audio.volume = clamped;
        }
        store.set(radioVolumeAtom, clamped);
        try {
            localStorage.setItem('radio.volume', String(clamped));
        } catch {
            // ignore localStorage quota errors
        }
    }

    getVolume(): number {
        return this.outputGain ? this.outputGain.gain.value : this.audio.volume;
    }

    /** 把电台元素接进音频图，供内录取流。音量旋钮只影响喇叭，不压低录音。 */
    captureGraph(): { context: AudioContext; source: MediaElementAudioSourceNode } {
        if (this.audioContext && this.mediaSource) {
            return { context: this.audioContext, source: this.mediaSource };
        }
        const context = new AudioContext();
        const source = context.createMediaElementSource(this.audio);
        const gain = context.createGain();
        gain.gain.value = this.audio.volume;
        this.audio.volume = 1;
        source.connect(gain);
        gain.connect(context.destination);
        this.audioContext = context;
        this.mediaSource = source;
        this.outputGain = gain;
        return { context, source };
    }

    canCaptureStream(): boolean {
        if (this.hls) return true;
        return isLocalForwarderUrl(this.audio.currentSrc || this.audio.src || '');
    }

    setStopHook(fn: (() => void) | null): void {
        this.afterStop = fn;
    }

    replayCurrent(): void {
        this.directFallback = false;
        this.sawProxyFailure = false;
        setRadioProxyRouteBroken(false);
        const station = store.get(radioCurrentStationAtom);
        const playback = store.get(radioPlaybackStateAtom);
        if (!station || playback === 'idle' || playback === 'paused') return;
        void this.play(station);
    }

    private resolveSpec(station: IRadioBrowserMusicItem): string {
        if (isDomesticStation(station) || this.directFallback || isRadioProxyRouteBroken()) {
            return 'direct';
        }
        return getRadioProxySpec();
    }

    private noteRouteHealthy(): void {
        const confirmedDirect = this.directFallback;
        const station = store.get(radioCurrentStationAtom);
        const wantedProxy = !!station && this.proxyWanted(station);
        this.reconnects = 0;
        this.directFallback = false;
        if (confirmedDirect && wantedProxy) {
            if (setRadioProxyRouteBroken(true)) {
                showToast(i18n.t('radio.proxy_station_ok'), { type: 'info', duration: 5200 });
            }
            return;
        }
        if (this.lastSpec !== 'direct') {
            this.sawProxyFailure = false;
            setRadioProxyRouteBroken(false);
        }
    }

    private scheduleReconnect(err?: unknown): void {
        const station = store.get(radioCurrentStationAtom);
        const state = store.get(radioPlaybackStateAtom);
        if (!station || state === 'idle' || state === 'paused') return;
        if (isAutoplayBlocked(err)) {
            this.directFallback = false;
            store.set(radioPlaybackErrorAtom, 'blocked');
            store.set(radioPlaybackStateAtom, 'error');
            return;
        }

        const wantedProxy = this.proxyWanted(station);
        const usedProxy = this.lastSpec !== 'direct';
        if (wantedProxy && usedProxy && !this.directFallback) {
            this.sawProxyFailure = true;
            if (this.proxyRetryPending) return;
            if (this.reconnects < 1) {
                this.proxyRetryPending = true;
                this.reconnects += 1;
                this.notice('retry', 'radio.proxy_retry', 'warn');
                store.set(radioPlaybackErrorAtom, 'proxy');
                store.set(radioPlaybackStateAtom, 'buffering');
                this.delayReplay(station, 700);
                return;
            }
            this.directFallback = true;
            this.reconnects = 0;
            this.notice('fallback', 'radio.proxy_fallback', 'warn');
            store.set(radioPlaybackErrorAtom, 'proxy_direct');
            store.set(radioPlaybackStateAtom, 'buffering');
            this.delayReplay(station, 400);
            return;
        }

        store.set(radioPlaybackErrorAtom, describePlayError(err, this.audio));
        if (this.directFallback || this.reconnects >= 3) {
            this.finishAsStationFailure();
            return;
        }
        this.reconnects += 1;
        store.set(radioPlaybackStateAtom, 'buffering');
        this.delayReplay(station, 800 * this.reconnects);
    }

    private finishAsStationFailure(): void {
        const blamedProxy = this.sawProxyFailure;
        this.directFallback = false;
        store.set(radioPlaybackStateAtom, 'error');
        if (!blamedProxy) return;
        this.notice('station', 'radio.station_unavailable', 'warn');
    }

    private delayReplay(station: IRadioBrowserMusicItem, delay: number): void {
        const session = this.loadSessionId;
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = window.setTimeout(() => {
            if (this.loadSessionId !== session) return;
            const current = store.get(radioCurrentStationAtom);
            if (!current || current.id !== station.id) return;
            void this.play(current, { reconnect: true });
        }, delay);
    }

    private notice(kind: string, key: string, type: 'info' | 'warn'): void {
        const station = store.get(radioCurrentStationAtom);
        const token = `${station?.id ?? ''}:${kind}`;
        if (this.notices.has(token)) return;
        this.notices.add(token);
        showToast(i18n.t(key), { type, duration: type === 'info' ? 5200 : 3600 });
    }

    private proxyWanted(station: IRadioBrowserMusicItem): boolean {
        return !isDomesticStation(station) && getRadioProxySpec() !== 'direct';
    }

    private prepareCrossOrigin(url: string): void {
        this.audio.crossOrigin = isLocalForwarderUrl(url) ? 'anonymous' : null;
    }

    private destroyHls(): void {
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
    }

    private isHls(url: string, station?: IRadioBrowserMusicItem): boolean {
        if (station?.radioBrowser?.isHls === true) return true;
        try {
            return new URL(url).pathname.endsWith('.m3u8');
        } catch {
            return url.includes('.m3u8');
        }
    }
}

function isAutoplayBlocked(err: unknown): boolean {
    return err instanceof DOMException && err.name === 'NotAllowedError';
}

function describePlayError(err: unknown, audio: HTMLAudioElement): RadioPlayError {
    const code = audio.error?.code;
    if (code === 3) return 'decode';
    if (code === 4) return 'unsupported';
    if (err instanceof DOMException) {
        if (err.name === 'NotAllowedError') return 'blocked';
        if (err.name === 'NotSupportedError') return 'unsupported';
    }
    return 'network';
}

function isLocalForwarderUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    } catch {
        return false;
    }
}

function isDomesticStation(station: IRadioBrowserMusicItem): boolean {
    return station.id.startsWith('domestic-') || station.radioBrowser.tags.includes('domestic');
}

export function radioPlaybackUrl(rawUrl: string, proxySpec?: string): string {
    const forwarded = requestForwarder.isProxyRequired(rawUrl)
        ? requestForwarder.buildProxyUrl(rawUrl, undefined, true)
        : rawUrl;
    if (!isLocalForwarderUrl(forwarded)) return forwarded;
    const parsed = new URL(forwarded);
    if (!parsed.searchParams.has('proxy')) {
        parsed.searchParams.set('proxy', proxySpec ?? getRadioProxySpec());
    }
    return parsed.toString();
}

export const radioAudioPlayer = new RadioAudioPlayer();
