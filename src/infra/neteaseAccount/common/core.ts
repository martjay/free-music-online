/**
 * 网易云账号业务核心
 *
 * 只负责接口编排与数据映射；Cookie 的读取与 HTTP 发送由各运行时的 transport 提供，
 * 登录令牌 MUSIC_U 不经过本模块。
 */
import { buildWeapiBody } from './weapi';
import type {
    INeteaseUserProfile,
    INeteaseMediaSource,
    INeteaseLyricResult,
    INeteaseRadarResult,
    INeteasePlaylist,
    INeteasePlaylistDetail,
    INeteasePlaylistPage,
} from '@appTypes/infra/neteaseAccount';

export const NETEASE_ORIGIN = 'https://music.163.com';
export const NETEASE_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
/** 单次请求超时，超时后由调用方回退到插件音源 */
export const NETEASE_REQUEST_TIMEOUT_MS = 8000;

export interface INeteaseSession {
    /** 是否存在 MUSIC_U 登录 Cookie */
    loggedIn: boolean;
    /** __csrf Cookie，weapi 请求体需要 */
    csrf: string;
}

export interface INeteaseTransport {
    getSession(): Promise<INeteaseSession>;
    /**
     * 携带账号 Cookie 请求 music.163.com 并解析 JSON。
     * 非 2xx 或超时必须抛错，供上层区分「网络失败」与「明确未登录」。
     */
    request<T>(method: 'GET' | 'POST', pathWithQuery: string, body?: string): Promise<T>;
}

// 应用音质键与插件约定一致：low=128k、standard=320k、high=无损、super=Hi-Res
const APP_TO_NETEASE_LEVEL: Record<IMusic.IQualityKey, string> = {
    low: 'standard',
    standard: 'exhigh',
    high: 'lossless',
    super: 'hires',
};

const NETEASE_LEVEL_TO_APP: Record<string, IMusic.IQualityKey> = {
    standard: 'low',
    higher: 'low',
    exhigh: 'standard',
    lossless: 'high',
    hires: 'super',
};

const PROFILE_CACHE_TTL = 30_000;
const RADAR_PLAYLIST_NAME = '私人雷达';
/** 歌单列表和歌单曲目都按这个数量翻页，避免详情接口把长列表截成一屏。 */
export const NETEASE_PLAYLIST_PAGE_SIZE = 50;

type RawSong = Record<string, any>;

interface RawPlaylistBrief {
    id?: string | number;
    name?: string;
    copywriter?: string;
    description?: string;
    picUrl?: string;
    coverImgUrl?: string;
    creator?: { nickname?: string };
    trackCount?: number;
    /** 5 是「我喜欢的音乐」 */
    specialType?: number;
}

type RawPlaylistDetail = RawPlaylistBrief & {
    tracks?: RawSong[];
    trackIds?: Array<{ id?: string | number }>;
};

function positiveId(value: unknown): string | undefined {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    if (typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value)) return value;
    return undefined;
}

function completePlaylist(raw: RawPlaylistBrief): INeteasePlaylist {
    const id = positiveId(raw?.id);
    if (!id) throw new Error('网易云歌单数据不完整');
    return {
        id,
        name: raw.name?.trim() || '未命名歌单',
        creator: raw.creator?.nickname ?? '',
        songCount:
            Number.isSafeInteger(raw.trackCount) && (raw.trackCount ?? 0) >= 0
                ? raw.trackCount
                : undefined,
        description: nonemptyText(raw.description) || nonemptyText(raw.copywriter),
        artwork: normalizeUrl(raw.coverImgUrl || raw.picUrl),
        specialType:
            Number.isSafeInteger(raw.specialType) && (raw.specialType ?? 0) >= 0
                ? raw.specialType
                : undefined,
    };
}

function nonemptyText(value?: string): string | undefined {
    const text = value?.trim();
    return text ? text : undefined;
}

function normalizeUrl(url?: string): string {
    if (!url) return '';
    return url.startsWith('//') ? `https:${url}` : url;
}

function mapSong(item: RawSong): IMusic.IMusicItem {
    const artists = Array.isArray(item.ar)
        ? item.ar
              .map((a: any) => a.name)
              .filter(Boolean)
              .join(' / ')
        : (item.artists?.map((a: any) => a.name).join(' / ') ?? '未知歌手');

    return {
        id: String(item.id ?? ''),
        platform: 'wy',
        title: item.name ?? '未知歌曲',
        artist: artists || '未知歌手',
        album: item.al?.name ?? item.album?.name ?? '',
        artwork: normalizeUrl(item.al?.picUrl ?? item.album?.picUrl),
        duration: Math.round((item.dt ?? item.duration ?? 0) / 1000),
        reason: item.reason,
    };
}

/** 优先精确匹配「私人雷达」，避免误命中「时光雷达」「新歌雷达」等官方歌单 */
function findRadarPlaylist(list: RawPlaylistBrief[]): RawPlaylistBrief | undefined {
    const named = list.filter((p) => p.id && p.name);
    return (
        named.find((p) => p.name === RADAR_PLAYLIST_NAME) ??
        named.find((p) => p.name!.includes(RADAR_PLAYLIST_NAME))
    );
}

/** 把应用音质键转换为网易云 level；非法输入按标准音质处理 */
export function toNeteaseLevel(quality?: string): string {
    return APP_TO_NETEASE_LEVEL[toAppQuality(quality)];
}

function toAppQuality(quality?: string): IMusic.IQualityKey {
    return Object.prototype.hasOwnProperty.call(APP_TO_NETEASE_LEVEL, quality ?? '')
        ? (quality as IMusic.IQualityKey)
        : 'standard';
}

export function createNeteaseCore(transport: INeteaseTransport) {
    let cachedProfile: INeteaseUserProfile | null = null;
    let lastProfileFetchTime = 0;

    async function weapi<T>(
        path: string,
        data: Record<string, unknown>,
        session?: INeteaseSession,
    ): Promise<T> {
        const { csrf } = session ?? (await transport.getSession());
        const body = await buildWeapiBody({ ...data, csrf_token: csrf });
        return transport.request<T>('POST', path, body);
    }

    async function getProfile(force = false): Promise<INeteaseUserProfile | null> {
        if (!force && cachedProfile && Date.now() - lastProfileFetchTime < PROFILE_CACHE_TTL) {
            return cachedProfile;
        }

        const session = await transport.getSession();
        if (!session.loggedIn) {
            cachedProfile = null;
            return null;
        }

        let result: {
            profile?: {
                userId?: string | number;
                nickname?: string;
                avatarUrl?: string;
                signature?: string;
                vipType?: number;
            } | null;
            account?: { id?: string | number } | null;
        };
        try {
            result = await weapi('/weapi/w/nuser/account/get', {}, session);
        } catch {
            // 网络失败或超时不等于退出登录：保留上次的资料，避免页面闪回登录引导
            return cachedProfile;
        }

        // 接口正常返回但没有用户信息，说明令牌已失效，这才是真正的未登录
        const userId = String(result.profile?.userId ?? result.account?.id ?? '');
        if (!userId) {
            cachedProfile = null;
            return null;
        }

        cachedProfile = {
            userId,
            // 空昵称交给渲染层按当前语言兜底
            nickname: result.profile?.nickname?.trim() ?? '',
            avatarUrl: normalizeUrl(result.profile?.avatarUrl),
            vipType: result.profile?.vipType,
            signature: result.profile?.signature,
            accountHint: `UID: ${userId}`,
        };
        lastProfileFetchTime = Date.now();
        return cachedProfile;
    }

    async function getDailyRecommendSongs(): Promise<IMusic.IMusicItem[]> {
        const result = await weapi<{ code?: number; data?: { dailySongs?: RawSong[] } }>(
            '/weapi/v3/discovery/recommend/songs',
            { offset: 0, total: true, limit: 30 },
        );
        if (result.code !== 200 || !result.data?.dailySongs) return [];
        return result.data.dailySongs.map(mapSong);
    }

    async function getPrivateFmSongs(): Promise<IMusic.IMusicItem[]> {
        const result = await weapi<{
            code?: number;
            data?: RawSong[] | { songs?: RawSong[] };
        }>('/weapi/v1/radio/get', {
            offset: 0,
            total: true,
            limit: 30,
        });
        if (result.code !== 200) return [];

        // 不同网易云客户端版本的私人漫游响应可能直接返回数组，或包在 data.songs 中。
        const data = Array.isArray(result.data)
            ? result.data
            : (result.data?.songs ?? (result as { songs?: RawSong[] }).songs ?? []);
        return data.map((item) => {
            const song = item.songInfo ?? item.song ?? item;
            return mapSong(song);
        });
    }

    async function getPrivateRadarSongs(): Promise<INeteaseRadarResult> {
        let radar: RawPlaylistBrief | undefined;

        // 1. 先在每日推荐歌单里找私人雷达
        try {
            const res = await weapi<{ code?: number; recommend?: RawPlaylistBrief[] }>(
                '/weapi/v1/discovery/recommend/resource',
                {},
            );
            if (res.code === 200 && Array.isArray(res.recommend)) {
                radar = findRadarPlaylist(res.recommend);
            }
        } catch {
            // 推荐歌单失败时继续尝试用户歌单
        }

        // 2. 再在用户自建/收藏歌单里找
        const profile = radar ? null : await getProfile();
        if (!radar && profile?.userId) {
            try {
                const res = await weapi<{ code?: number; playlist?: RawPlaylistBrief[] }>(
                    '/weapi/user/playlist',
                    { uid: profile.userId, offset: 0, limit: 100, includeVideo: false },
                );
                if (res.code === 200 && Array.isArray(res.playlist)) {
                    radar = findRadarPlaylist(res.playlist);
                }
            } catch {
                // 继续向下兜底
            }
        }

        // 3. 拉取雷达歌单。n 必须为 1：n 过大时整段响应被截断，trackIds 只剩大约 35 首。
        if (radar?.id) {
            const playlistId = String(radar.id);
            const playlist = await readPlaylist(playlistId, 1);
            const trackIds = (playlist.trackIds ?? [])
                .map((row) => positiveId(row?.id))
                .filter((id): id is string => Boolean(id));
            const firstIds = trackIds.slice(0, NETEASE_PLAYLIST_PAGE_SIZE);
            let songs: IMusic.IMusicItem[] = [];
            if (firstIds.length > 0) {
                try {
                    songs = await getPlaylistSongs(firstIds);
                } catch {
                    songs = [];
                }
            }
            return {
                playlistId,
                title: playlist.name || radar.name,
                description: playlist.description || radar.copywriter || radar.description,
                artwork: normalizeUrl(playlist.coverImgUrl || radar.picUrl || radar.coverImgUrl),
                trackIds,
                songs,
            };
        }

        // 兜底：账号没有私人雷达歌单时用每日推荐代替，标题与说明由渲染层按语言显示
        return {
            isFallback: true,
            songs: await getDailyRecommendSongs(),
        };
    }

    async function getUserPlaylists(offset: number): Promise<INeteasePlaylistPage> {
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
            throw new Error('无效的网易云歌单页码');
        }
        const profile = await getProfile();
        if (!profile?.userId) throw new Error('网易云账号已退出');
        const result = await weapi<{
            code?: number;
            playlist?: RawPlaylistBrief[];
            more?: boolean;
        }>('/weapi/user/playlist', {
            uid: profile.userId,
            offset,
            limit: NETEASE_PLAYLIST_PAGE_SIZE,
            includeVideo: false,
        });
        if (result.code !== 200 || !Array.isArray(result.playlist)) {
            throw new Error('网易云歌单数据不完整');
        }
        const entries = result.playlist.map(completePlaylist);
        return {
            items: Array.from(new Map(entries.map((item) => [item.id, item])).values()),
            nextOffset: result.more ? offset + NETEASE_PLAYLIST_PAGE_SIZE : null,
        };
    }

    async function readPlaylist(playlistId: string, count: number): Promise<RawPlaylistDetail> {
        if (!positiveId(playlistId)) throw new Error('无效的网易云歌单');
        const result = await weapi<{ code?: number; playlist?: RawPlaylistDetail }>(
            '/weapi/v6/playlist/detail',
            { id: playlistId, n: count, s: 0 },
        );
        if (
            result.code !== 200 ||
            positiveId(result.playlist?.id) !== playlistId ||
            !result.playlist
        ) {
            throw new Error('网易云歌单数据不完整');
        }
        return result.playlist;
    }

    async function getPlaylistDetail(playlistId: string): Promise<INeteasePlaylistDetail> {
        // n 取 1：tracks 只留一首，trackIds 仍是完整曲目。n 过大时响应会被截断，列表就只剩几十首。
        const playlist = await readPlaylist(playlistId, 1);
        if (!Array.isArray(playlist.trackIds)) throw new Error('网易云歌单曲目数据不完整');
        const trackIds = playlist.trackIds.map((row) => {
            const id = positiveId(row?.id);
            if (!id) throw new Error('网易云歌单曲目数据不完整');
            return id;
        });
        return {
            title: playlist.name?.trim() ?? '',
            description: nonemptyText(playlist.description) || nonemptyText(playlist.copywriter),
            creator: nonemptyText(playlist.creator?.nickname),
            artwork: normalizeUrl(playlist.coverImgUrl || playlist.picUrl) || undefined,
            songCount: trackIds.length,
            trackIds,
        };
    }

    async function getPlaylistSongs(ids: string[]): Promise<IMusic.IMusicItem[]> {
        if (ids.length > NETEASE_PLAYLIST_PAGE_SIZE || ids.some((id) => !positiveId(id))) {
            throw new Error('无效的网易云歌曲清单');
        }
        if (ids.length === 0) return [];
        const uniqueIds = [...new Set(ids)];
        const result = await weapi<{ code?: number; songs?: RawSong[] }>('/weapi/v3/song/detail', {
            c: `[${uniqueIds.map((id) => `{"id":${id}}`).join(',')}]`,
            ids: `[${uniqueIds.join(',')}]`,
        });
        if (result.code !== 200 || !Array.isArray(result.songs)) {
            throw new Error('网易云歌单曲目数据不完整');
        }
        const songs = new Map(
            result.songs
                .filter((row) => positiveId(row?.id))
                .map((row) => [String(row.id), mapSong(row)]),
        );
        return ids.flatMap((id) => {
            const song = songs.get(id);
            return song ? [song] : [];
        });
    }

    async function getMusicUrl(
        songId: string,
        quality?: string,
    ): Promise<INeteaseMediaSource | null> {
        if (!/^\d+$/.test(songId)) return null;
        if (!(await transport.getSession()).loggedIn) return null;

        // 服务端会自动降到账号可用的最高音质（实测非会员请求 lossless/hires 均返回 exhigh），
        // 因此只请求一次，不再逐级重试
        const result = await weapi<{
            code?: number;
            data?: Array<{
                url?: string | null;
                code?: number;
                level?: string;
                freeTrialInfo?: unknown;
            }>;
        }>('/weapi/song/enhance/player/url/v1', {
            ids: JSON.stringify([Number(songId)]),
            level: toNeteaseLevel(quality),
            encodeType: 'flac',
        });

        const item = result.data?.[0];
        if (result.code !== 200 || !item || item.code !== 200 || !item.url) return null;
        // 非会员播放会员歌曲时只返回试听片段，交回插件获取完整音源
        if (item.freeTrialInfo) return null;

        return {
            url: item.url,
            quality: (item.level && NETEASE_LEVEL_TO_APP[item.level]) || toAppQuality(quality),
            headers: { Referer: `${NETEASE_ORIGIN}/`, 'User-Agent': NETEASE_UA },
        };
    }

    async function getLyric(songId: string): Promise<INeteaseLyricResult | null> {
        if (!/^\d+$/.test(songId)) return null;
        try {
            const data = await transport.request<{
                lrc?: { lyric?: string };
                tlyric?: { lyric?: string };
            }>('GET', `/api/song/lyric?id=${songId}&lv=1&kv=1&tv=-1`);
            return { rawLrc: data.lrc?.lyric, translation: data.tlyric?.lyric };
        } catch {
            return null;
        }
    }

    function clearCache() {
        cachedProfile = null;
        lastProfileFetchTime = 0;
    }

    async function createQrLogin(): Promise<string> {
        const result = await weapi<{ unikey?: string }>('/weapi/login/qrcode/unikey', { type: 1 });
        const key = result.unikey?.trim() ?? '';
        if (!key) throw new Error('qr key missing');
        return key;
    }

    async function pollQrLogin(key: string): Promise<{ code: number; cookie?: string }> {
        const result = await weapi<{ code?: number; cookie?: string }>(
            '/weapi/login/qrcode/client/login',
            { key, type: 1 },
        );
        return { code: result.code ?? 0, cookie: result.cookie };
    }

    return {
        getProfile,
        getDailyRecommendSongs,
        getPrivateFmSongs,
        getPrivateRadarSongs,
        getUserPlaylists,
        getPlaylistDetail,
        getPlaylistSongs,
        getMusicUrl,
        getLyric,
        clearCache,
        createQrLogin,
        pollQrLogin,
    };
}

export type INeteaseCore = ReturnType<typeof createNeteaseCore>;
