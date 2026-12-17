import { tauriInvoke } from '@infra/tauriBridge/ipc';
import type { IRadioBrowserMusicItem } from '@common/radioBrowser';
import {
    getRadioProxySpec,
    isRadioProxyRouteBroken,
    setRadioProxyRouteBroken,
} from '@infra/radioBrowser/proxy';
import i18n from '@infra/i18n/renderer';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { radioPlaybackUrl } from './services/radioAudioPlayer';

const PROBE_KEY = 'radio-browser-probe:v2';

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

async function probeOnce(station: IRadioBrowserMusicItem, proxySpec: string): Promise<boolean> {
    const url = radioPlaybackUrl(station.url, proxySpec);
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

/** 代理开着时，代理失败再直连试一次。直连能通就不当成电台坏了。 */
export async function probeWorldStation(station: IRadioBrowserMusicItem): Promise<boolean> {
    const spec = getRadioProxySpec();
    if (spec === 'direct' || isRadioProxyRouteBroken()) return probeOnce(station, 'direct');
    if (await probeOnce(station, spec)) {
        setRadioProxyRouteBroken(false);
        return true;
    }
    const viaDirect = await probeOnce(station, 'direct');
    if (viaDirect && setRadioProxyRouteBroken(true)) {
        showToast(i18n.t('radio.proxy_probe_direct'), { type: 'warn', duration: 5200 });
    }
    return viaDirect;
}
