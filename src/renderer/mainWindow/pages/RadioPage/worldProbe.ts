import { tauriInvoke } from '@infra/tauriBridge/ipc';
import type { IRadioBrowserMusicItem } from '@common/radioBrowser';
import { radioPlaybackUrl } from './services/radioAudioPlayer';

const PROBE_KEY = 'radio-browser-probe:v1';

export type WorldProbeVerdicts = Record<string, 'ok' | 'bad'>;

export function loadWorldProbeVerdicts(): WorldProbeVerdicts {
    try {
        const raw = localStorage.getItem(PROBE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as WorldProbeVerdicts;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

export function saveWorldProbeVerdicts(verdicts: WorldProbeVerdicts): void {
    try {
        localStorage.setItem(PROBE_KEY, JSON.stringify(verdicts));
    } catch {
        // 隐私模式或配额满时放弃记住结果
    }
}

function streamLooksPlayable(statusCode: number, contentType: string): boolean {
    if (statusCode !== 200 && statusCode !== 206) return false;
    const type = contentType.toLowerCase();
    if (!type) return true;
    if (type.includes('html') || type.includes('json') || type.includes('xml')) return false;
    if (type.startsWith('text/') && !type.includes('mpegurl')) return false;
    return true;
}

/** 走和播放一样的代理地址，只看开头几个字节能不能拉下来。 */
export async function probeWorldStation(station: IRadioBrowserMusicItem): Promise<boolean> {
    const url = radioPlaybackUrl(station.url);
    if (!url.startsWith('http://') && !url.startsWith('https://')) return false;
    try {
        const result = await tauriInvoke<{ statusCode: number; contentType: string }>(
            'probe_media_url',
            { url },
        );
        return streamLooksPlayable(result?.statusCode ?? 0, result?.contentType ?? '');
    } catch {
        return false;
    }
}
