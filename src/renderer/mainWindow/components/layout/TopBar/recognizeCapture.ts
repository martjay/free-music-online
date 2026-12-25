import { getRuntimePlatform, type RuntimePlatform } from '@common/runtimePlatform';

export type RecognizeMode = 'mic' | 'playback';

export interface RecognizeCaptureTick {
    level: number;
    elapsedMs: number;
    hasSignal: boolean;
}

export interface RecognizeCaptureHandle {
    stop: () => void;
    fellBackToMic: boolean;
}

const PROBE_SECONDS = [3.5, 6.5, 9.5];

/**
 * 浏览器采集。Windows 的声卡内录走 Rust；这里覆盖话筒，以及 macOS / Android
 * 上系统允许的“正在播放”（优先共享系统声音，没有音轨时改听话筒外放）。
 */
export async function startWebCapture(
    mode: RecognizeMode,
    onTick: (tick: RecognizeCaptureTick) => void,
    onPcm: (pcmBase64: string, probeIndex: number) => void,
): Promise<RecognizeCaptureHandle> {
    const platform = getRuntimePlatform();
    const opened = await openStream(mode, platform);
    const stream = opened.stream;
    const audioContext = new AudioContext();
    const source = audioContext.createMediaStreamSource(stream);
    const processor = audioContext.createScriptProcessor(4096, 1, 1);
    const mute = audioContext.createGain();
    mute.gain.value = 0;

    const samples: number[] = [];
    let frac = 0;
    let stopped = false;
    let lastTick = 0;
    const started = performance.now();
    const fired = new Set<number>();
    const srcRate = audioContext.sampleRate || 48000;

    processor.onaudioprocess = (event) => {
        if (stopped) return;
        const channel = event.inputBuffer.getChannelData(0);
        appendResampled(
            channel,
            srcRate,
            samples,
            (next) => {
                frac = next;
            },
            frac,
        );
        const now = performance.now();
        if (now - lastTick > 70) {
            lastTick = now;
            const level = rms(channel);
            onTick({
                level,
                elapsedMs: now - started,
                hasSignal: level > 0.04,
            });
        }
        const seconds = samples.length / 16000;
        PROBE_SECONDS.forEach((mark, index) => {
            if (fired.has(index) || seconds < mark) return;
            fired.add(index);
            onPcm(encodePcm(samples), index);
        });
        if (seconds >= 12) {
            stop();
        }
    };

    source.connect(processor);
    processor.connect(mute);
    mute.connect(audioContext.destination);

    const stop = () => {
        if (stopped) return;
        stopped = true;
        processor.onaudioprocess = null;
        processor.disconnect();
        source.disconnect();
        mute.disconnect();
        stream.getTracks().forEach((track) => track.stop());
        void audioContext.close();
    };

    stream.getAudioTracks().forEach((track) => {
        track.addEventListener('ended', stop);
    });

    return { stop, fellBackToMic: opened.fellBackToMic };
}

async function openStream(
    mode: RecognizeMode,
    platform: RuntimePlatform,
): Promise<{ stream: MediaStream; fellBackToMic: boolean }> {
    if (mode === 'playback' && platform !== 'android' && navigator.mediaDevices?.getDisplayMedia) {
        try {
            const shared = await navigator.mediaDevices.getDisplayMedia({
                video: { frameRate: 1, width: 16, height: 16 },
                audio: {
                    echoCancellation: false,
                    noiseSuppression: false,
                    autoGainControl: false,
                },
            });
            if (shared.getAudioTracks().length > 0) {
                // 停掉画面轨道会让整路共享一起结束，所以画面留着，只取声音。
                return { stream: shared, fellBackToMic: false };
            }
            shared.getTracks().forEach((track) => track.stop());
        } catch (error) {
            if (isPermissionDismissed(error)) throw error;
        }
    }

    const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
            echoCancellation: mode === 'mic',
            noiseSuppression: mode === 'mic',
            autoGainControl: mode !== 'playback',
            channelCount: 1,
        },
        video: false,
    });
    return { stream, fellBackToMic: mode === 'playback' };
}

function isPermissionDismissed(error: unknown): boolean {
    const name = error instanceof DOMException ? error.name : '';
    return name === 'NotAllowedError' || name === 'AbortError';
}

function appendResampled(
    input: Float32Array,
    srcRate: number,
    out: number[],
    setFrac: (value: number) => void,
    frac: number,
) {
    if (srcRate === 16000) {
        for (let i = 0; i < input.length; i += 1) {
            out.push(clampSample(input[i] ?? 0));
        }
        return;
    }
    const step = srcRate / 16000;
    let pos = frac;
    while (pos < input.length - 1) {
        const i0 = Math.floor(pos);
        const i1 = i0 + 1;
        const t = pos - i0;
        const a = input[i0] ?? 0;
        const b = input[i1] ?? a;
        out.push(clampSample(a + (b - a) * t));
        pos += step;
    }
    setFrac(pos - input.length);
}

function clampSample(value: number): number {
    const clamped = Math.max(-1, Math.min(1, value));
    return Math.round(clamped * 32767);
}

function rms(input: Float32Array): number {
    if (input.length === 0) return 0;
    let sum = 0;
    for (let i = 0; i < input.length; i += 1) {
        const value = input[i] ?? 0;
        sum += value * value;
    }
    return Math.min(1, Math.sqrt(Math.sqrt(sum / input.length) * 4.5));
}

function encodePcm(samples: number[]): string {
    const bytes = new Uint8Array(samples.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < samples.length; i += 1) {
        view.setInt16(i * 2, samples[i] ?? 0, true);
    }
    let binary = '';
    const stride = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += stride) {
        const slice = bytes.subarray(offset, offset + stride);
        binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
}
