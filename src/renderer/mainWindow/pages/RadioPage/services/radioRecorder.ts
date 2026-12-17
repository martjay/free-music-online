/**
 * 电台内录。只从本播放器的音频图取流，不打开麦克风，也不录系统里其他软件。
 * 音量旋钮在图的后面，所以把声音调小不会把文件一起录小。
 */
import { Mp3Encoder } from '@breezystack/lamejs';
import { atom, getDefaultStore, useAtomValue } from 'jotai';
import { resolveDownloadDirectory } from '@common/downloadPath';
import { isMobileApp } from '@common/runtimePlatform';
import appConfig from '@infra/appConfig/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import i18n from '@infra/i18n/renderer';
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { joinPath } from '@infra/tauriBridge/bridges/data/pathUtils';
import systemUtil from '@infra/systemUtil/renderer';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { radioAudioPlayer } from './radioAudioPlayer';

const REC_DIR = '_REC_Files';
const store = getDefaultStore();

export interface RadioRecordingState {
    active: boolean;
    elapsedSec: number;
    saving: boolean;
    fileName: string;
}

const idleRecording: RadioRecordingState = {
    active: false,
    elapsedSec: 0,
    saving: false,
    fileName: '',
};

export const radioRecordingAtom = atom<RadioRecordingState>(idleRecording);
export const radioRecordingsOpenAtom = atom(false);

export function useRadioRecording(): RadioRecordingState {
    return useAtomValue(radioRecordingAtom);
}

export function useRadioRecordingsOpen(): boolean {
    return useAtomValue(radioRecordingsOpenAtom);
}

export function setRadioRecordingsOpen(open: boolean): void {
    store.set(radioRecordingsOpenAtom, open);
}

export interface RadioRecordingFile {
    name: string;
    path: string;
    size: number;
}

const MP3_RATE = 44100;
const MP3_KBPS = 128;
const WORKLET_NAME = 'radio-rec-processor';
const WORKLET_SOURCE = `
class RadioRecProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 4096;
    this.got = 0;
    this.pending = null;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channels = input.length;
    const frames = input[0].length;
    if (!this.pending || this.pending.length !== channels) {
      this.pending = Array.from({ length: channels }, () => new Float32Array(this.size));
      this.got = 0;
    }
    let offset = 0;
    while (offset < frames) {
      const count = Math.min(this.size - this.got, frames - offset);
      for (let channel = 0; channel < channels; channel++) {
        this.pending[channel].set(input[channel].subarray(offset, offset + count), this.got);
      }
      this.got += count;
      offset += count;
      if (this.got === this.size) {
        const ready = this.pending;
        this.pending = Array.from({ length: channels }, () => new Float32Array(this.size));
        this.got = 0;
        this.port.postMessage(ready);
      }
    }
    return true;
  }
}
registerProcessor('${WORKLET_NAME}', RadioRecProcessor);
`;

let workletUrl = '';
const workletReady = new WeakSet<AudioContext>();
let recordingOn = false;
let encoder: Mp3Encoder | null = null;
let tapNode: AudioNode | null = null;
let tapMute: GainNode | null = null;
let tapSource: MediaElementAudioSourceNode | null = null;
let scriptTap: ScriptProcessorNode | null = null;
let filePath = '';
let startedAt = 0;
let timer = 0;
let writeChain: Promise<void> = Promise.resolve();
let writeError: unknown = null;
let stopping = false;

function patchRecording(patch: Partial<RadioRecordingState>): void {
    store.set(radioRecordingAtom, { ...store.get(radioRecordingAtom), ...patch });
}

export function radioRecordingDirectory(): string {
    const fallback = window.globalContext?.appPath?.defaultDownloadPath ?? '';
    const configured = appConfig.getConfigByKey('download.path');
    const download = resolveDownloadDirectory({
        configured,
        fallback,
        restrictToDir: isMobileApp() ? fallback : null,
    });
    return joinPath(download, REC_DIR);
}

async function ensureRecordingDir(): Promise<string> {
    const dir = radioRecordingDirectory();
    await tauriInvoke('fs_mkdir', { path: dir });
    return dir;
}

function safeTitle(title: string): string {
    let cleaned = '';
    for (const char of title) {
        const code = char.charCodeAt(0);
        cleaned += code < 32 || '<>:"/\\|?*'.includes(char) ? ' ' : char;
    }
    cleaned = cleaned.replace(/\s+/g, ' ').trim();
    return (cleaned || 'radio').slice(0, 60);
}

function stamp(date: Date): string {
    const p = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(binary);
}

function copyBytes(bytes: ArrayBufferView): Uint8Array {
    // lamejs 返回的是 Int8Array。直接按有符号值转字符串时，0xFF 会变成 65535，btoa 会抛错。
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice();
}

function enqueueBytes(bytes: ArrayBufferView, path: string): void {
    if (bytes.byteLength === 0) return;
    const copy = copyBytes(bytes);
    writeChain = writeChain.then(async () => {
        const step = 48 * 1024;
        for (let i = 0; i < copy.length; i += step) {
            try {
                const data = bytesToBase64(copy.subarray(i, Math.min(i + step, copy.length)));
                await tauriInvoke('fs_append_base64', { path, data });
            } catch (err) {
                writeError = err;
                throw err;
            }
        }
    });
}

function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
    if (fromRate === toRate) return input;
    const length = Math.max(1, Math.round((input.length * toRate) / fromRate));
    const out = new Float32Array(length);
    const scale = (input.length - 1) / Math.max(1, length - 1);
    for (let i = 0; i < length; i++) {
        const pos = i * scale;
        const left = Math.floor(pos);
        const right = Math.min(left + 1, input.length - 1);
        const mix = pos - left;
        out[i] = input[left] * (1 - mix) + input[right] * mix;
    }
    return out;
}

function floatTo16(input: Float32Array): Int16Array {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
        const sample = Math.max(-1, Math.min(1, input[i] ?? 0));
        out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }
    return out;
}

function encodeChunk(channels: Float32Array[], fromRate: number, path: string): void {
    if (!encoder || channels.length === 0 || !channels[0]) return;
    const left = resample(channels[0], fromRate, MP3_RATE);
    const right = resample(channels[1] ?? channels[0], fromRate, MP3_RATE);
    const length = Math.min(left.length, right.length);
    const mp3 = encoder.encodeBuffer(
        floatTo16(left.subarray(0, length)),
        floatTo16(right.subarray(0, length)),
    );
    if (mp3.length > 0) enqueueBytes(mp3, path);
}

async function ensureWorklet(context: AudioContext): Promise<void> {
    if (workletReady.has(context)) return;
    if (!workletUrl) {
        workletUrl = URL.createObjectURL(
            new Blob([WORKLET_SOURCE], { type: 'application/javascript' }),
        );
    }
    await context.audioWorklet.addModule(workletUrl);
    workletReady.add(context);
}

function detachCapture(): void {
    if (scriptTap) {
        scriptTap.onaudioprocess = null;
        scriptTap = null;
    }
    if (tapSource && tapNode) {
        try {
            tapSource.disconnect(tapNode);
        } catch {
            // 节点已经拆掉时忽略
        }
    }
    try {
        tapNode?.disconnect();
    } catch {
        // ignore
    }
    try {
        tapMute?.disconnect();
    } catch {
        // ignore
    }
    tapNode = null;
    tapMute = null;
    tapSource = null;
}

function feedCapture(channels: Float32Array[], sampleRate: number, path: string): void {
    if (!recordingOn || channels.length === 0 || !channels[0]) return;
    encodeChunk(channels, sampleRate, path);
}

function attachWorklet(
    context: AudioContext,
    source: MediaElementAudioSourceNode,
    mute: GainNode,
    path: string,
): boolean {
    if (!context.audioWorklet) return false;
    const node = new AudioWorkletNode(context, WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 2,
    });
    node.port.onmessage = (event: MessageEvent<Float32Array[]>) => {
        if (!Array.isArray(event.data)) return;
        feedCapture(event.data, context.sampleRate, path);
    };
    source.connect(node);
    node.connect(mute);
    mute.connect(context.destination);
    tapNode = node;
    tapMute = mute;
    tapSource = source;
    return true;
}

function attachScript(
    context: AudioContext,
    source: MediaElementAudioSourceNode,
    mute: GainNode,
    path: string,
): boolean {
    const factory = context as AudioContext & {
        createScriptProcessor?: (
            size: number,
            inputs: number,
            outputs: number,
        ) => ScriptProcessorNode;
    };
    if (!factory.createScriptProcessor) return false;
    let script: ScriptProcessorNode;
    try {
        script = factory.createScriptProcessor(4096, 2, 1);
    } catch {
        script = factory.createScriptProcessor(4096, 1, 1);
    }
    script.onaudioprocess = (event) => {
        const input = event.inputBuffer;
        const channels: Float32Array[] = [];
        for (let index = 0; index < input.numberOfChannels; index += 1) {
            channels.push(input.getChannelData(index).slice());
        }
        feedCapture(channels, context.sampleRate, path);
    };
    source.connect(script);
    script.connect(mute);
    mute.connect(context.destination);
    tapNode = script;
    tapMute = mute;
    tapSource = source;
    scriptTap = script;
    return true;
}

async function attachCapture(
    context: AudioContext,
    source: MediaElementAudioSourceNode,
    mute: GainNode,
    path: string,
): Promise<boolean> {
    try {
        await ensureWorklet(context);
        if (attachWorklet(context, source, mute, path)) return true;
    } catch {
        detachCapture();
    }
    try {
        return attachScript(context, source, mute, path);
    } catch {
        detachCapture();
        return false;
    }
}

async function discardFile(path: string): Promise<void> {
    if (!path) return;
    try {
        await fsUtil.rimraf(path);
    } catch {
        // 没写成的文件删不掉也没关系
    }
}

export async function toggleRadioRecording(title: string): Promise<void> {
    if (store.get(radioRecordingAtom).saving) return;
    if (recordingOn) {
        await finishRadioRecording();
        return;
    }
    await startRadioRecording(title);
}

async function startRadioRecording(title: string): Promise<void> {
    const playback = store.get(radioRecordingAtom);
    if (playback.active || playback.saving || recordingOn) return;
    if (!radioAudioPlayer.canCaptureStream()) {
        showToast(i18n.t('radio.record_uncapturable'), { type: 'warn' });
        return;
    }
    let graph: { context: AudioContext; source: MediaElementAudioSourceNode };
    try {
        graph = radioAudioPlayer.captureGraph();
        if (graph.context.state === 'suspended') await graph.context.resume();
    } catch {
        showToast(i18n.t('radio.record_unsupported'), { type: 'warn' });
        return;
    }

    let dir = '';
    try {
        dir = await ensureRecordingDir();
    } catch {
        showToast(i18n.t('radio.record_failed'), { type: 'warn' });
        return;
    }
    const fileName = `${stamp(new Date())}_${safeTitle(title)}.mp3`;
    const path = joinPath(dir, fileName);
    encoder = new Mp3Encoder(2, MP3_RATE, MP3_KBPS);
    const mute = graph.context.createGain();
    mute.gain.value = 0;
    if (!(await attachCapture(graph.context, graph.source, mute, path))) {
        encoder = null;
        showToast(i18n.t('radio.record_unsupported'), { type: 'warn' });
        return;
    }
    filePath = path;
    startedAt = Date.now();
    stopping = false;
    recordingOn = true;
    writeError = null;
    writeChain = Promise.resolve();
    window.clearInterval(timer);
    timer = window.setInterval(() => {
        if (!store.get(radioRecordingAtom).active) return;
        patchRecording({ elapsedSec: Math.floor((Date.now() - startedAt) / 1000) });
    }, 500);
    patchRecording({ active: true, elapsedSec: 0, saving: false, fileName });
}

export async function finishRadioRecording(): Promise<void> {
    const path = filePath;
    const elapsed = startedAt ? Date.now() - startedAt : 0;
    if (!recordingOn || stopping) return;
    stopping = true;
    window.clearInterval(timer);
    patchRecording({ active: false, saving: true });
    detachCapture();
    await new Promise((resolve) => window.setTimeout(resolve, 40));
    recordingOn = false;
    try {
        const tail = encoder?.flush();
        encoder = null;
        if (tail && tail.length > 0) enqueueBytes(tail, path);
        await writeChain;
        if (writeError) throw writeError;
    } catch {
        await discardFile(path);
        filePath = '';
        patchRecording(idleRecording);
        showToast(i18n.t('radio.record_failed'), { type: 'warn' });
        stopping = false;
        return;
    }
    const sizes = await tauriInvoke<(number | null)[]>('fs_file_sizes', { paths: [path] }).catch(
        () => [null],
    );
    const size = sizes[0] ?? 0;
    filePath = '';
    stopping = false;
    patchRecording(idleRecording);
    if (elapsed < 800 || size < 1024) {
        await discardFile(path);
        showToast(i18n.t('radio.record_too_short'), { type: 'warn' });
        return;
    }
    showToast(i18n.t('radio.record_saved'), {
        type: 'info',
        duration: 4200,
        actionLabel: i18n.t('radio.recordings_open'),
        onAction: () => {
            void openRadioRecordingFolder();
        },
    });
}

export async function listRadioRecordings(): Promise<RadioRecordingFile[]> {
    const dir = radioRecordingDirectory();
    const names = await tauriInvoke<string[]>('fs_read_dir', { path: dir }).catch(() => []);
    const audio = names.filter((name) => /\.(mp3|webm|m4a|ogg|wav)$/i.test(name));
    audio.sort((a, b) => b.localeCompare(a));
    const paths = audio.map((name) => joinPath(dir, name));
    const sizes = await tauriInvoke<(number | null)[]>('fs_file_sizes', { paths }).catch(() => []);
    const activeName = store.get(radioRecordingAtom).fileName;
    return audio
        .map((name, index) => ({
            name,
            path: paths[index] ?? joinPath(dir, name),
            size: sizes[index] ?? 0,
        }))
        .filter((file) => file.name !== activeName && file.size > 0);
}

export async function deleteRadioRecording(path: string): Promise<void> {
    await fsUtil.rimraf(path);
}

export async function openRadioRecordingFolder(): Promise<void> {
    try {
        const dir = await ensureRecordingDir();
        systemUtil.openPath(dir);
    } catch {
        showToast(i18n.t('radio.record_folder_failed'), { type: 'warn' });
    }
}

radioAudioPlayer.setStopHook(() => {
    if (!store.get(radioRecordingAtom).active) return;
    void finishRadioRecording();
});
