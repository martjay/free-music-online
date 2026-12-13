import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { RADIO_BROWSER_PLATFORM, type IRadioBrowserMusicItem } from '@common/radioBrowser';

export type DomesticCategory = 'central' | 'music' | 'news' | 'traffic' | 'general';

export interface IDomesticChannel {
    id: string;
    title: string;
    region: string;
    category: DomesticCategory;
    /** 预设线路不需要再问网易云要地址 */
    presetUrl?: string;
}

const PRESETS: IDomesticChannel[] = [
    {
        id: 'cnr-news',
        title: '中国之声',
        region: '央广',
        category: 'central',
        presetUrl: 'https://satellitepull.cnr.cn/live/wxzgzs/playlist.m3u8',
    },
    {
        id: 'cnr-music',
        title: '音乐之声',
        region: '央广',
        category: 'central',
        presetUrl: 'https://satellitepull.cnr.cn/live/wxyyzs/playlist.m3u8',
    },
    {
        id: 'cnr-economy',
        title: '经济之声',
        region: '央广',
        category: 'central',
        presetUrl: 'https://satellitepull.cnr.cn/live/wxjjzs/playlist.m3u8',
    },
    {
        id: 'cri-news',
        title: '环球资讯广播',
        region: '央广',
        category: 'central',
        presetUrl: 'https://sk.cri.cn/905.m3u8',
    },
];

const DIRECTORY: Array<{ id: number; category: DomesticCategory }> = [
    { id: 1, category: 'music' },
    { id: 2, category: 'news' },
    { id: 3, category: 'traffic' },
    { id: 9, category: 'general' },
];

interface IHttpPayload {
    statusCode: number;
    body: string;
}

const playUrlCache = new Map<string, { url: string; program: string; at: number }>();
const PLAY_URL_TTL_MS = 2 * 60 * 1000;

async function readJson(url: string): Promise<unknown> {
    const response = await tauriInvoke<IHttpPayload>('http_request', {
        url,
        options: {
            method: 'GET',
            timeoutMs: 8000,
            headers: {
                Accept: 'application/json',
                Referer: 'https://music.163.com/',
            },
        },
    });
    if (!response || response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error('国内电台请求失败');
    }
    return JSON.parse(response.body) as unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

async function loadCategory(
    categoryId: number,
    category: DomesticCategory,
): Promise<IDomesticChannel[]> {
    const params = new URLSearchParams({
        categoryId: String(categoryId),
        regionId: '0',
        limit: '80',
        lastId: '0',
        score: '-1',
    });
    const payload = await readJson(
        `https://music.163.com/api/voice/broadcast/channel/list?${params}`,
    );
    const data = asRecord(asRecord(payload)?.data);
    const list = Array.isArray(data?.list) ? data.list : [];
    const channels: IDomesticChannel[] = [];
    for (const entry of list) {
        const row = asRecord(entry);
        const id = typeof row?.id === 'number' ? String(row.id) : '';
        const title = typeof row?.name === 'string' ? row.name.trim() : '';
        const region = typeof row?.regionName === 'string' ? row.regionName : '';
        if (!/^[1-9]\d{0,17}$/.test(id) || !title) continue;
        channels.push({ id, title: title.slice(0, 80), region, category });
    }
    return channels;
}

export async function loadDomesticChannels(): Promise<IDomesticChannel[]> {
    const directories = await Promise.all(
        DIRECTORY.map((entry) => loadCategory(entry.id, entry.category).catch(() => [])),
    );
    const channels = [...PRESETS];
    const seen = new Set(channels.map((item) => item.id));
    for (const page of directories) {
        for (const channel of page) {
            if (seen.has(channel.id)) continue;
            seen.add(channel.id);
            channels.push(channel);
        }
    }
    return channels;
}

const PROBE_KEY = 'domestic-radio-probe:v2';
const PROBE_KEY_V1 = 'domestic-radio-probe:v1';

export type DomesticProbeVerdict = 'ok' | 'bad';

export interface DomesticProbeMemory {
    verdicts: Record<string, DomesticProbeVerdict>;
    /** 上次测完后的电台 id 顺序。下次打开直接用，不用再测一遍。 */
    order: string[];
}

function readVerdict(value: unknown): DomesticProbeVerdict | null {
    return value === 'ok' || value === 'bad' ? value : null;
}

export function loadDomesticProbeMemory(): DomesticProbeMemory {
    try {
        const current = localStorage.getItem(PROBE_KEY);
        if (current) {
            const parsed = JSON.parse(current) as {
                verdicts?: Record<string, unknown>;
                order?: unknown;
            };
            const verdicts: Record<string, DomesticProbeVerdict> = {};
            for (const [id, value] of Object.entries(parsed.verdicts ?? {})) {
                const verdict = readVerdict(value);
                if (verdict) verdicts[id] = verdict;
            }
            const order = Array.isArray(parsed.order)
                ? parsed.order.filter((id): id is string => typeof id === 'string')
                : [];
            return { verdicts, order };
        }
        const legacy = localStorage.getItem(PROBE_KEY_V1);
        if (!legacy) return { verdicts: {}, order: [] };
        const parsed = JSON.parse(legacy) as Record<string, unknown>;
        const verdicts: Record<string, DomesticProbeVerdict> = {};
        for (const [id, value] of Object.entries(parsed)) {
            const verdict = readVerdict(value);
            if (verdict) verdicts[id] = verdict;
        }
        return { verdicts, order: [] };
    } catch {
        return { verdicts: {}, order: [] };
    }
}

export function saveDomesticProbeMemory(memory: DomesticProbeMemory): void {
    try {
        localStorage.setItem(PROBE_KEY, JSON.stringify(memory));
    } catch {
        // 无痕模式只保留这次会话里的排序
    }
}

/** 听不了的排到后面，其余保持上次记住的顺序。 */
export function orderDomesticChannels(
    channels: IDomesticChannel[],
    memory: DomesticProbeMemory,
): IDomesticChannel[] {
    const rank = new Map(memory.order.map((id, index) => [id, index]));
    return channels
        .map((item, index) => ({ item, index }))
        .sort((left, right) => {
            const leftBad = memory.verdicts[left.item.id] === 'bad' ? 1 : 0;
            const rightBad = memory.verdicts[right.item.id] === 'bad' ? 1 : 0;
            if (leftBad !== rightBad) return leftBad - rightBad;
            const leftRank = rank.get(left.item.id);
            const rightRank = rank.get(right.item.id);
            if (leftRank != null && rightRank != null && leftRank !== rightRank) {
                return leftRank - rightRank;
            }
            if (leftRank != null && rightRank == null) return -1;
            if (leftRank == null && rightRank != null) return 1;
            return left.index - right.index;
        })
        .map((entry) => entry.item);
}

function streamLooksPlayable(statusCode: number, contentType: string): boolean {
    if (statusCode !== 200 && statusCode !== 206) return false;
    const type = contentType.toLowerCase();
    if (!type) return true;
    if (type.includes('html') || type.includes('json') || type.includes('xml')) return false;
    if (type.startsWith('text/') && !type.includes('mpegurl')) return false;
    return true;
}

/** 只看响应头，确认这条直播现在拉得下来。 */
export async function probeDomesticChannel(channel: IDomesticChannel): Promise<boolean> {
    let url = channel.presetUrl ?? '';
    if (!url) {
        try {
            const opened = await openDomesticChannel(channel);
            url = opened.station.url;
        } catch {
            return false;
        }
    }
    if (!url.startsWith('https://')) return false;
    try {
        const result = await tauriInvoke<{ statusCode: number; contentType: string }>(
            'probe_media_url',
            {
                url,
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
                    Referer: 'https://music.163.com/',
                },
            },
        );
        return streamLooksPlayable(result?.statusCode ?? 0, result?.contentType ?? '');
    } catch {
        return false;
    }
}

export async function openDomesticChannel(channel: IDomesticChannel): Promise<{
    station: IRadioBrowserMusicItem;
    program: string;
}> {
    let url = channel.presetUrl ?? '';
    let program = '';
    if (!url) {
        const cached = playUrlCache.get(channel.id);
        if (cached && Date.now() - cached.at < PLAY_URL_TTL_MS) {
            return {
                program: cached.program,
                station: domesticStation(channel, cached.url, cached.program),
            };
        }
        const params = new URLSearchParams({ channelId: channel.id });
        const payload = await readJson(
            `https://music.163.com/api/voice/broadcast/channel/currentinfo?${params}`,
        );
        const data = asRecord(asRecord(payload)?.data);
        const playUrl = typeof data?.playUrl === 'string' ? data.playUrl.trim() : '';
        const programName =
            typeof data?.programName === 'string'
                ? data.programName
                : typeof asRecord(data?.program)?.name === 'string'
                  ? String(asRecord(data?.program)?.name)
                  : '';
        program = programName.trim();
        if (!playUrl.startsWith('https://')) {
            throw new Error('没有可播放地址');
        }
        url = playUrl;
        playUrlCache.set(channel.id, { url, program, at: Date.now() });
    }
    return {
        program,
        station: domesticStation(channel, url, program),
    };
}

function domesticStation(
    channel: IDomesticChannel,
    url: string,
    program: string,
): IRadioBrowserMusicItem {
    const hls = url.toLowerCase().includes('.m3u8');
    return {
        platform: RADIO_BROWSER_PLATFORM,
        id: `domestic-${channel.id}`,
        title: channel.title,
        artist: channel.region || '国内',
        album: program,
        duration: 0,
        url,
        radioBrowser: {
            country: channel.region || '中国',
            countryCode: 'CN',
            language: 'chinese',
            tags: ['domestic'],
            codec: hls ? 'HLS' : 'MP3',
            bitrate: 64,
            isHls: hls,
            clickCount: 0,
            clickTrend: 0,
            votes: 0,
        },
    };
}
