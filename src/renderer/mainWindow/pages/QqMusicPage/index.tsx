import {
    useCallback,
    useDeferredValue,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
    ArrowLeft,
    FolderPlus,
    Heart,
    ListMusic,
    LogIn,
    LogOut,
    Music2,
    RotateCw,
    Sparkles,
    User,
} from 'lucide-react';
import { RequestStatus } from '@common/constant';
import { getRuntimePlatform } from '@common/runtimePlatform';
import { isQqSessionChanged } from '@infra/qqAccount/common/constant';
import qqAccount, { useQqAccountStatus } from '@infra/qqAccount/renderer';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { TabBar, type TabItem } from '../../components/ui/TabBar';
import { SongToolbar } from '../../components/ui/SongToolbar';
import { ListPagerBar } from '../../components/ui/ListPager';
import { SongTable, type RowInteractionDetail } from '../../components/business/SongTable';
import { FavoriteButton } from '../../components/business/FavoriteButton';
import { DownloadButton } from '../../components/business/DownloadButton';
import { Button } from '../../components/ui/Button';
import { Chip } from '../../components/ui/Chip';
import { ListFooter } from '../../components/ui/ListFooter';
import MediaGrid, { type IMediaGridItem } from '../../components/ui/MediaGrid';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import { showContextMenu } from '../../components/ui/ContextMenu/contextMenuManager';
import { showModal } from '../../components/ui/Modal/modalManager';
import { showToast } from '../../components/ui/Toast';
import './index.scss';

type QqTab = 'likes' | 'recommend' | 'playlists';
type PlaylistScope = 'created' | 'collected';

interface PlaylistGridItem extends IMediaGridItem {
    creator?: string;
    songCount?: number;
}

interface PlaylistDetail {
    playlistId: string;
    title: string;
    songs: IMusic.IMusicItem[];
    /** number = 下一页 offset；null = 已到底 */
    nextOffset: number | null;
    status: RequestStatus;
    loadMoreStatus: RequestStatus;
}

function mergePlaylists(
    previous: PlaylistGridItem[],
    incoming: PlaylistGridItem[],
): PlaylistGridItem[] {
    if (previous.length === 0) return incoming;
    const seen = new Set(previous.map((item) => item.id));
    return [...previous, ...incoming.filter((item) => !seen.has(item.id))];
}

function toPlaylistGridItem(item: {
    id: string;
    name: string;
    creator?: string;
    songCount?: number;
    artwork?: string;
}): PlaylistGridItem {
    return {
        id: item.id,
        title: item.name,
        artwork: item.artwork,
        artist: item.creator,
        creator: item.creator,
        songCount: item.songCount,
        platform: 'tx',
    };
}

export default function QqMusicPage() {
    const { t } = useTranslation();
    const { status: accountStatus, refresh } = useQqAccountStatus();
    const userId = accountStatus.profile?.userId ?? '';

    const [activeTab, setActiveTab] = useState<QqTab>('likes');
    const [recommendSongs, setRecommendSongs] = useState<IMusic.IMusicItem[]>([]);
    const [recommendStatus, setRecommendStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [recommendHasMore, setRecommendHasMore] = useState(false);
    const [recommendMoreStatus, setRecommendMoreStatus] = useState<RequestStatus>(
        RequestStatus.Idle,
    );
    const [likesDetail, setLikesDetail] = useState<PlaylistDetail | null>(null);

    const [playlistScope, setPlaylistScope] = useState<PlaylistScope>('created');
    const [playlists, setPlaylists] = useState<PlaylistGridItem[]>([]);
    const [playlistStatus, setPlaylistStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [playlistNextOffset, setPlaylistNextOffset] = useState<number | null>(null);
    const [playlistLoadMoreStatus, setPlaylistLoadMoreStatus] = useState<RequestStatus>(
        RequestStatus.Done,
    );
    const [playlistDetail, setPlaylistDetail] = useState<PlaylistDetail | null>(null);

    const [searchValue, setSearchValue] = useState('');
    const deferredSearch = useDeferredValue(searchValue);
    const [playlistQuery, setPlaylistQuery] = useState('');
    const deferredPlaylistQuery = useDeferredValue(playlistQuery);
    const [songPage, setSongPage] = useState(0);
    const [gridPage, setGridPage] = useState(0);
    const [isLoggingIn, setIsLoggingIn] = useState(false);
    const avatarUrl = accountStatus.profile?.avatarUrl ?? '';
    const [avatarFailed, setAvatarFailed] = useState(false);
    useEffect(() => {
        setAvatarFailed(false);
    }, [avatarUrl]);
    const [isLoggingOut, setIsLoggingOut] = useState(false);

    // 会话代数 + 请求序号：账号切换、退出登录、切换歌单范围时都能丢弃迟到响应
    const generationRef = useRef(0);
    const currentUserIdRef = useRef('');
    const previousUserIdRef = useRef('');
    const recommendSeqRef = useRef(0);
    const playlistSeqRef = useRef(0);
    const detailSeqRef = useRef(0);
    const recommendStatusRef = useRef(recommendStatus);
    const playlistStatusRef = useRef(playlistStatus);
    const playlistLoadMoreStatusRef = useRef(playlistLoadMoreStatus);
    const playlistNextOffsetRef = useRef<number | null>(playlistNextOffset);
    const detailNextOffsetRef = useRef<number | null>(null);
    const detailLoadMoreStatusRef = useRef<RequestStatus>(RequestStatus.Done);

    currentUserIdRef.current = userId;
    recommendStatusRef.current = recommendStatus;
    playlistStatusRef.current = playlistStatus;
    playlistLoadMoreStatusRef.current = playlistLoadMoreStatus;
    playlistNextOffsetRef.current = playlistNextOffset;
    detailNextOffsetRef.current = playlistDetail?.nextOffset ?? null;
    detailLoadMoreStatusRef.current = playlistDetail?.loadMoreStatus ?? RequestStatus.Done;

    const clearLists = useCallback(() => {
        recommendSeqRef.current++;
        playlistSeqRef.current++;
        detailSeqRef.current++;
        recommendStatusRef.current = RequestStatus.Idle;
        playlistStatusRef.current = RequestStatus.Idle;
        playlistLoadMoreStatusRef.current = RequestStatus.Done;
        playlistNextOffsetRef.current = null;
        detailNextOffsetRef.current = null;
        setRecommendSongs([]);
        setRecommendStatus(RequestStatus.Idle);
        setRecommendHasMore(false);
        setRecommendMoreStatus(RequestStatus.Idle);
        setLikesDetail(null);
        setPlaylists([]);
        setPlaylistStatus(RequestStatus.Idle);
        setPlaylistNextOffset(null);
        setPlaylistLoadMoreStatus(RequestStatus.Done);
        setPlaylistDetail(null);
        detailLoadMoreStatusRef.current = RequestStatus.Done;
        setSearchValue('');
    }, []);

    // 换号时在绘制新账号资料前清空旧歌单和推荐。
    useLayoutEffect(() => {
        if (previousUserIdRef.current === userId) return;
        previousUserIdRef.current = userId;
        generationRef.current += 1;
        clearLists();
    }, [userId, clearLists]);

    const loadRecommendations = useCallback(
        async (targetUserId: string, force = false) => {
            if (!targetUserId) return;
            if (!force && recommendStatusRef.current === RequestStatus.Pending) return;

            const seq = ++recommendSeqRef.current;
            const generation = generationRef.current;
            recommendStatusRef.current = RequestStatus.Pending;
            setRecommendStatus(RequestStatus.Pending);
            try {
                const songs = await qqAccount.getRecommendations(targetUserId);
                if (
                    seq !== recommendSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                recommendStatusRef.current = RequestStatus.Done;
                setRecommendSongs(songs);
                setRecommendHasMore(songs.length > 0);
                setRecommendMoreStatus(RequestStatus.Idle);
                setRecommendStatus(RequestStatus.Done);
            } catch (error) {
                if (
                    seq !== recommendSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                if (isQqSessionChanged(error)) {
                    const next = await refresh(true);
                    if (!next.connected || next.profile?.userId !== targetUserId) return;
                }
                recommendStatusRef.current = RequestStatus.Error;
                setRecommendStatus(RequestStatus.Error);
            }
        },
        [refresh],
    );

    const loadPlaylists = useCallback(
        async (targetUserId: string, scope: PlaylistScope, mode: 'replace' | 'append') => {
            if (!targetUserId) return;
            if (mode === 'append' && playlistLoadMoreStatusRef.current === RequestStatus.Pending) {
                return;
            }
            const offset = mode === 'append' ? playlistNextOffsetRef.current : 0;
            if (mode === 'append' && offset == null) return;

            const seq = ++playlistSeqRef.current;
            const generation = generationRef.current;
            if (mode === 'append') {
                playlistLoadMoreStatusRef.current = RequestStatus.Pending;
                setPlaylistLoadMoreStatus(RequestStatus.Pending);
            } else {
                playlistStatusRef.current = RequestStatus.Pending;
                setPlaylistStatus(RequestStatus.Pending);
            }

            try {
                const page = await qqAccount.getPlaylists({
                    collected: scope === 'collected',
                    offset,
                    expectedUserId: targetUserId,
                });
                if (
                    seq !== playlistSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                const items = page.items.map(toPlaylistGridItem);
                if (mode === 'append') {
                    playlistLoadMoreStatusRef.current = RequestStatus.Done;
                    setPlaylists((previous) => mergePlaylists(previous, items));
                    setPlaylistLoadMoreStatus(RequestStatus.Done);
                } else {
                    playlistStatusRef.current = RequestStatus.Done;
                    playlistLoadMoreStatusRef.current = RequestStatus.Done;
                    setPlaylists(items);
                    setPlaylistStatus(RequestStatus.Done);
                    setPlaylistLoadMoreStatus(RequestStatus.Done);
                }
                setPlaylistNextOffset(page.nextOffset ?? null);
            } catch (error) {
                if (
                    seq !== playlistSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                if (isQqSessionChanged(error)) {
                    const next = await refresh(true);
                    if (!next.connected || next.profile?.userId !== targetUserId) return;
                }
                if (mode === 'append') {
                    playlistLoadMoreStatusRef.current = RequestStatus.Error;
                    setPlaylistLoadMoreStatus(RequestStatus.Error);
                } else {
                    playlistStatusRef.current = RequestStatus.Error;
                    setPlaylistStatus(RequestStatus.Error);
                }
            }
        },
        [refresh],
    );

    const loadPlaylistSongs = useCallback(
        async (
            target: { playlistId: string; title: string },
            targetUserId: string,
            mode: 'replace' | 'append',
        ) => {
            if (!targetUserId) return;
            if (mode === 'append' && detailLoadMoreStatusRef.current === RequestStatus.Pending) {
                return;
            }
            const offset = mode === 'append' ? detailNextOffsetRef.current : 0;
            if (mode === 'append' && offset == null) return;

            const seq = ++detailSeqRef.current;
            const generation = generationRef.current;
            if (mode === 'append') {
                detailLoadMoreStatusRef.current = RequestStatus.Pending;
            } else {
                detailLoadMoreStatusRef.current = RequestStatus.Done;
            }
            setPlaylistDetail((previous) => {
                if (!previous || previous.playlistId !== target.playlistId) return previous;
                return mode === 'append'
                    ? { ...previous, loadMoreStatus: RequestStatus.Pending }
                    : { ...previous, status: RequestStatus.Pending };
            });

            try {
                const result = await qqAccount.getPlaylistSongs({
                    playlistId: target.playlistId,
                    offset,
                    expectedUserId: targetUserId,
                });
                if (
                    seq !== detailSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                if (mode === 'append') detailLoadMoreStatusRef.current = RequestStatus.Done;
                setPlaylistDetail((previous) => {
                    if (!previous || previous.playlistId !== target.playlistId) return previous;
                    return {
                        ...previous,
                        title: result.title || previous.title || target.title,
                        songs:
                            mode === 'append' ? [...previous.songs, ...result.songs] : result.songs,
                        nextOffset: result.nextOffset ?? null,
                        status: RequestStatus.Done,
                        loadMoreStatus: RequestStatus.Done,
                    };
                });
            } catch (error) {
                if (
                    seq !== detailSeqRef.current ||
                    generation !== generationRef.current ||
                    targetUserId !== currentUserIdRef.current
                ) {
                    return;
                }
                if (isQqSessionChanged(error)) {
                    const next = await refresh(true);
                    if (!next.connected || next.profile?.userId !== targetUserId) return;
                }
                if (mode === 'append') detailLoadMoreStatusRef.current = RequestStatus.Error;
                setPlaylistDetail((previous) => {
                    if (!previous || previous.playlistId !== target.playlistId) return previous;
                    return mode === 'append'
                        ? { ...previous, loadMoreStatus: RequestStatus.Error }
                        : { ...previous, status: RequestStatus.Error };
                });
            }
        },
        [refresh],
    );

    // 已登录且当前 Tab 尚未加载时拉取；错误态留给用户手动重试
    useEffect(() => {
        if (!userId || activeTab !== 'recommend') return;
        if (recommendStatus === RequestStatus.Idle) void loadRecommendations(userId);
    }, [userId, activeTab, recommendStatus, loadRecommendations]);

    const loadRecommendMore = useCallback(async () => {
        if (!userId || recommendMoreStatus === RequestStatus.Pending || !recommendHasMore) return;
        setRecommendMoreStatus(RequestStatus.Pending);
        const generation = generationRef.current;
        const seq = recommendSeqRef.current;
        try {
            const incoming = await qqAccount.getRecommendations(userId, recommendSongs.length);
            if (generation !== generationRef.current || seq !== recommendSeqRef.current) return;
            const seen = new Set(recommendSongs.map((item) => String(item.id)));
            const fresh = incoming.filter((item) => !seen.has(String(item.id)));
            setRecommendSongs((previous) => [...previous, ...fresh]);
            setRecommendHasMore(fresh.length > 0);
            setRecommendMoreStatus(RequestStatus.Idle);
        } catch {
            if (generation !== generationRef.current) return;
            setRecommendMoreStatus(RequestStatus.Error);
        }
    }, [recommendHasMore, recommendMoreStatus, recommendSongs, userId]);

    const loadLikes = useCallback(
        async (targetUserId: string, mode: 'replace' | 'append') => {
            const generation = generationRef.current;
            if (mode === 'replace') {
                setLikesDetail({
                    playlistId: '',
                    title: '',
                    songs: [],
                    nextOffset: null,
                    status: RequestStatus.Pending,
                    loadMoreStatus: RequestStatus.Done,
                });
            } else {
                setLikesDetail((previous) =>
                    previous ? { ...previous, loadMoreStatus: RequestStatus.Pending } : previous,
                );
            }
            try {
                let playlistId = '';
                let title = '';
                let songOffset = 0;
                if (mode === 'append') {
                    playlistId = likesDetail?.playlistId ?? '';
                    title = likesDetail?.title ?? '';
                    songOffset = likesDetail?.nextOffset ?? 0;
                    if (!playlistId || likesDetail?.nextOffset == null) return;
                } else {
                    let offset = 0;
                    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
                        const page = await qqAccount.getPlaylists({
                            collected: false,
                            offset,
                            expectedUserId: targetUserId,
                        });
                        if (generation !== generationRef.current) return;
                        const liked = page.items.find((item) => item.name.includes('我喜欢'));
                        if (liked) {
                            playlistId = liked.id;
                            title = liked.name;
                            break;
                        }
                        if (page.nextOffset == null) break;
                        offset = page.nextOffset;
                    }
                    if (!playlistId) {
                        setLikesDetail({
                            playlistId: '',
                            title: '',
                            songs: [],
                            nextOffset: null,
                            status: RequestStatus.Done,
                            loadMoreStatus: RequestStatus.Done,
                        });
                        return;
                    }
                }
                const result = await qqAccount.getPlaylistSongs({
                    playlistId,
                    offset: songOffset,
                    expectedUserId: targetUserId,
                });
                if (generation !== generationRef.current) return;
                setLikesDetail((previous) => ({
                    playlistId,
                    title: result.title || title || previous?.title || '',
                    songs:
                        mode === 'append'
                            ? [...(previous?.songs ?? []), ...result.songs]
                            : result.songs,
                    nextOffset: result.nextOffset ?? null,
                    status: RequestStatus.Done,
                    loadMoreStatus: RequestStatus.Done,
                }));
            } catch {
                if (generation !== generationRef.current) return;
                setLikesDetail((previous) =>
                    mode === 'append' && previous
                        ? { ...previous, loadMoreStatus: RequestStatus.Error }
                        : {
                              playlistId: '',
                              title: '',
                              songs: [],
                              nextOffset: null,
                              status: RequestStatus.Error,
                              loadMoreStatus: RequestStatus.Done,
                          },
                );
            }
        },
        [likesDetail],
    );

    useEffect(() => {
        if (!userId || activeTab !== 'playlists' || playlistDetail) return;
        if (playlistStatus === RequestStatus.Idle) {
            void loadPlaylists(userId, playlistScope, 'replace');
        }
    }, [userId, activeTab, playlistScope, playlistDetail, playlistStatus, loadPlaylists]);

    const handleLogin = useCallback(async () => {
        if (isLoggingIn) return;
        if (getRuntimePlatform() === 'android') {
            showToast(t('qq.login_android_unavailable'), { type: 'warn' });
            return;
        }
        setIsLoggingIn(true);
        try {
            // 成功广播已携带原生验证后的资料，不再追加资料查询拖住 loading。
            await qqAccount.openLogin();
        } catch (error) {
            const code =
                typeof error === 'string' ? error : error instanceof Error ? error.message : '';
            const messageKey =
                code === 'QQ_LOGIN_CALLBACK_FAILED'
                    ? 'qq.login_callback_failed'
                    : code === 'QQ_LOGIN_TIMEOUT'
                      ? 'qq.login_timeout'
                      : 'qq.login_failed';
            showToast(t(messageKey), { type: 'warn' });
        } finally {
            setIsLoggingIn(false);
        }
    }, [isLoggingIn, t]);

    useEffect(() => {
        if (!userId || activeTab !== 'likes' || likesDetail) return;
        void loadLikes(userId, 'replace');
    }, [activeTab, likesDetail, loadLikes, userId]);

    useEffect(() => {
        if (!userId || activeTab !== 'likes' || !likesDetail) return;
        if (likesDetail.status !== RequestStatus.Done || likesDetail.nextOffset == null) return;
        if (likesDetail.loadMoreStatus !== RequestStatus.Done) return;
        void loadLikes(userId, 'append');
    }, [activeTab, likesDetail, loadLikes, userId]);

    useEffect(() => {
        if (activeTab !== 'recommend' || recommendStatus !== RequestStatus.Done) return;
        if (!recommendHasMore || recommendMoreStatus !== RequestStatus.Idle) return;
        if (recommendSongs.length >= 90) return;
        void loadRecommendMore();
    }, [
        activeTab,
        recommendHasMore,
        recommendMoreStatus,
        recommendSongs.length,
        recommendStatus,
        loadRecommendMore,
    ]);

    useEffect(() => {
        if (!userId || activeTab !== 'playlists' || playlistDetail) return;
        if (playlistStatus !== RequestStatus.Done || playlistNextOffset == null) return;
        if (playlistLoadMoreStatus !== RequestStatus.Done) return;
        void loadPlaylists(userId, playlistScope, 'append');
    }, [
        activeTab,
        loadPlaylists,
        playlistDetail,
        playlistLoadMoreStatus,
        playlistNextOffset,
        playlistScope,
        playlistStatus,
        userId,
    ]);

    useEffect(() => {
        if (!userId || !playlistDetail) return;
        if (playlistDetail.status !== RequestStatus.Done || playlistDetail.nextOffset == null)
            return;
        if (playlistDetail.loadMoreStatus !== RequestStatus.Done) return;
        void loadPlaylistSongs(
            { playlistId: playlistDetail.playlistId, title: playlistDetail.title },
            userId,
            'append',
        );
    }, [loadPlaylistSongs, playlistDetail, userId]);

    const handleLogout = useCallback(async () => {
        if (isLoggingOut) return;
        setIsLoggingOut(true);
        try {
            await qqAccount.logout();
            clearLists();
        } catch {
            showToast(t('qq.logout_failed'), { type: 'warn' });
        } finally {
            setIsLoggingOut(false);
        }
    }, [isLoggingOut, clearLists, t]);

    const handleRefresh = useCallback(async () => {
        const next = await refresh(true);
        const targetUserId = next.profile?.userId;
        if (!next.connected || !targetUserId) {
            showToast(t('qq.session_expired'), { type: 'warn' });
            return;
        }
        // 换号后的首屏由状态变化触发，不再用前一账号打开的歌单 ID。
        if (targetUserId !== userId) return;

        if (activeTab === 'recommend') {
            void loadRecommendations(targetUserId, true);
            return;
        }
        if (activeTab === 'likes') {
            void loadLikes(targetUserId, 'replace');
            return;
        }
        if (playlistDetail) {
            void loadPlaylistSongs(
                { playlistId: playlistDetail.playlistId, title: playlistDetail.title },
                targetUserId,
                'replace',
            );
            return;
        }
        void loadPlaylists(targetUserId, playlistScope, 'replace');
    }, [
        refresh,
        userId,
        activeTab,
        playlistDetail,
        playlistScope,
        loadRecommendations,
        loadLikes,
        loadPlaylistSongs,
        loadPlaylists,
        t,
    ]);

    const handleTabChange = useCallback((key: string) => {
        setActiveTab(key as QqTab);
        setSearchValue('');
        setPlaylistDetail(null);
        detailSeqRef.current++;
    }, []);

    const handleScopeChange = useCallback(
        (scope: PlaylistScope) => {
            if (scope === playlistScope) return;
            playlistSeqRef.current++;
            setPlaylistScope(scope);
            setPlaylists([]);
            setPlaylistStatus(RequestStatus.Idle);
            setPlaylistNextOffset(null);
            setPlaylistLoadMoreStatus(RequestStatus.Done);
            setPlaylistDetail(null);
            setSearchValue('');
        },
        [playlistScope],
    );

    const openPlaylist = useCallback(
        (item: PlaylistGridItem) => {
            detailSeqRef.current++;
            setPlaylistDetail({
                playlistId: item.id,
                title: item.title,
                songs: [],
                nextOffset: 0,
                status: RequestStatus.Pending,
                loadMoreStatus: RequestStatus.Done,
            });
            detailLoadMoreStatusRef.current = RequestStatus.Done;
            setSearchValue('');
            if (userId) {
                void loadPlaylistSongs(
                    { playlistId: item.id, title: item.title },
                    userId,
                    'replace',
                );
            }
        },
        [userId, loadPlaylistSongs],
    );

    const closeDetail = useCallback(() => {
        detailSeqRef.current++;
        detailLoadMoreStatusRef.current = RequestStatus.Done;
        setPlaylistDetail(null);
        setSearchValue('');
    }, []);

    const tabItems: TabItem[] = useMemo(
        () => [
            {
                key: 'likes',
                label: t('qq.my_likes'),
                icon: <Heart size={16} />,
            },
            {
                key: 'recommend',
                label: t('qq.guess_you_like'),
                icon: <Sparkles size={16} />,
            },
            {
                key: 'playlists',
                label: t('qq.my_playlists'),
                icon: <ListMusic size={16} />,
            },
        ],
        [t],
    );

    const currentSongs = playlistDetail
        ? playlistDetail.songs
        : activeTab === 'likes'
          ? (likesDetail?.songs ?? [])
          : activeTab === 'recommend'
            ? recommendSongs
            : [];

    const filteredPlaylists = useMemo(() => {
        const keyword = deferredPlaylistQuery.trim().toLowerCase();
        if (!keyword) return playlists;
        return playlists.filter(
            (item) =>
                item.title.toLowerCase().includes(keyword) ||
                (item.creator ?? '').toLowerCase().includes(keyword),
        );
    }, [deferredPlaylistQuery, playlists]);
    const gridPageCount = Math.max(1, Math.ceil(filteredPlaylists.length / 24));
    const safeGridPage = Math.min(gridPage, gridPageCount - 1);
    const playlistSlice = filteredPlaylists.slice(safeGridPage * 24, safeGridPage * 24 + 24);

    const filteredSongs = useMemo(() => {
        const keyword = deferredSearch.trim().toLowerCase();
        if (!keyword) return currentSongs;
        return currentSongs.filter(
            (item) =>
                item.title.toLowerCase().includes(keyword) ||
                (item.artist ?? '').toLowerCase().includes(keyword) ||
                (item.album ?? '').toLowerCase().includes(keyword),
        );
    }, [currentSongs, deferredSearch]);
    const songPageCount = Math.max(1, Math.ceil(filteredSongs.length / 50));
    const safeSongPage = Math.min(songPage, songPageCount - 1);
    const songSlice = filteredSongs.slice(safeSongPage * 50, safeSongPage * 50 + 50);

    useEffect(() => {
        setSongPage(0);
    }, [deferredSearch, activeTab, playlistDetail?.playlistId]);

    useEffect(() => {
        setGridPage(0);
    }, [deferredPlaylistQuery, playlistScope]);

    const skipPageScroll = useRef(true);
    useEffect(() => {
        if (skipPageScroll.current) {
            skipPageScroll.current = false;
            return;
        }
        const node = document.querySelector('.l-app-shell__content');
        if (node instanceof HTMLElement) node.scrollTop = 0;
    }, [safeSongPage, safeGridPage, activeTab, playlistDetail?.playlistId]);

    const songsReady = playlistDetail
        ? playlistDetail.status === RequestStatus.Done && playlistDetail.nextOffset == null
        : activeTab === 'likes'
          ? likesDetail?.status === RequestStatus.Done && likesDetail.nextOffset == null
          : activeTab !== 'recommend' ||
            (recommendStatus === RequestStatus.Done &&
                (!recommendHasMore || recommendSongs.length >= 90));

    const handlePlayAll = useCallback(() => {
        if (!songsReady || filteredSongs.length === 0) return;
        trackPlayer.playMusicWithReplaceQueue(deferredSearch.trim() ? filteredSongs : currentSongs);
    }, [currentSongs, deferredSearch, filteredSongs, songsReady]);

    const handleAddToSheet = useCallback(() => {
        if (filteredSongs.length === 0) return;
        showModal('AddMusicToSheetModal', { musicItems: filteredSongs });
    }, [filteredSongs]);

    const handleRowContextMenu = useCallback(
        ({ selectedItems }: RowInteractionDetail, e: MouseEvent) => {
            showContextMenu(
                'MusicItemMenu',
                { x: e.clientX, y: e.clientY },
                {
                    musicItems: selectedItems as IMusic.IMusicItem[],
                },
            );
        },
        [],
    );

    const detailSongsEmpty =
        playlistDetail?.status === RequestStatus.Pending && playlistDetail.songs.length === 0;
    const detailSongsError =
        playlistDetail?.status === RequestStatus.Error && playlistDetail?.songs.length === 0;

    const playlistSubtitle = useCallback(
        (item: PlaylistGridItem) => {
            const creator = item.creator || t('qq.unknown_creator');
            return item.songCount != null
                ? `${creator} · ${t('qq.song_count', { count: item.songCount })}`
                : creator;
        },
        [t],
    );

    return (
        <div className="p-qq-music">
            <div className="p-qq-music__header">
                {accountStatus.connected && accountStatus.profile ? (
                    <>
                        <div className="p-qq-music__user">
                            <div className="p-qq-music__avatar">
                                {avatarUrl && !avatarFailed ? (
                                    <img
                                        src={avatarUrl}
                                        alt={
                                            accountStatus.profile.nickname ||
                                            t('qq.default_nickname')
                                        }
                                        onError={() => setAvatarFailed(true)}
                                    />
                                ) : (
                                    <User size={28} />
                                )}
                            </div>
                            <div className="p-qq-music__user-info">
                                <div className="p-qq-music__user-name-row">
                                    <span className="p-qq-music__nickname">
                                        {accountStatus.profile.nickname || t('qq.default_nickname')}
                                    </span>
                                    <span className="p-qq-music__status-tag">
                                        {t('qq.connected_status')}
                                    </span>
                                </div>
                                <div className="p-qq-music__user-sub">
                                    <span>
                                        {accountStatus.profile.userId
                                            ? t('qq.account_id', {
                                                  id: accountStatus.profile.userId,
                                              })
                                            : t('qq.account_hint')}
                                    </span>
                                </div>
                            </div>
                        </div>
                        <div className="p-qq-music__actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<RotateCw size={14} />}
                                onClick={() => void handleRefresh()}
                            >
                                {t('qq.refresh')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<LogOut size={14} />}
                                loading={isLoggingOut}
                                onClick={() => void handleLogout()}
                            >
                                {t('qq.logout')}
                            </Button>
                        </div>
                    </>
                ) : (
                    <div className="p-qq-music__unlogged">
                        <div className="p-qq-music__unlogged-left">
                            <div className="p-qq-music__unlogged-icon">
                                <Music2 size={26} />
                            </div>
                            <div className="p-qq-music__unlogged-text">
                                <h3>{t('qq.login_tip_title')}</h3>
                                <p>{t('qq.login_tip_desc')}</p>
                            </div>
                        </div>
                        <Button
                            variant="primary"
                            size="md"
                            icon={<LogIn size={16} />}
                            loading={isLoggingIn}
                            onClick={() => void handleLogin()}
                        >
                            {t('qq.login')}
                        </Button>
                    </div>
                )}
            </div>

            {!isLoggingOut && !accountStatus.connected ? (
                <div className="p-qq-music__empty-card">
                    <Music2 size={48} strokeWidth={1.5} color="var(--color-text-secondary)" />
                    <p>{t('qq.empty_guide')}</p>
                    <Button
                        variant="primary"
                        size="md"
                        icon={<LogIn size={16} />}
                        loading={isLoggingIn}
                        onClick={() => void handleLogin()}
                    >
                        {t('qq.login_btn')}
                    </Button>
                </div>
            ) : (
                !isLoggingOut && (
                    <>
                        <div className="p-qq-music__tabs">
                            <TabBar
                                items={tabItems}
                                activeKey={activeTab}
                                mode="scroll"
                                onChange={handleTabChange}
                            />
                        </div>

                        {activeTab === 'recommend' ? (
                            <>
                                <div className="p-qq-music__meta-banner">
                                    <div>
                                        <span className="p-qq-music__meta-title">
                                            {t('qq.guess_you_like')}
                                        </span>
                                        <span>{t('qq.guess_desc')}</span>
                                    </div>
                                    <span>
                                        {t('qq.total_count', { count: recommendSongs.length })}
                                    </span>
                                </div>

                                <div className="p-qq-music__toolbar">
                                    <SongToolbar
                                        searchPlaceholder={t('playlist.sheet_search_placeholder')}
                                        searchValue={searchValue}
                                        onSearchChange={setSearchValue}
                                        onPlayAll={handlePlayAll}
                                        disabled={!songsReady || recommendSongs.length === 0}
                                    >
                                        <Button
                                            variant="secondary"
                                            size="md"
                                            icon={<FolderPlus size={16} />}
                                            onClick={handleAddToSheet}
                                            disabled={recommendSongs.length === 0}
                                        >
                                            {t('playlist.add_to_sheet_menu')}
                                        </Button>
                                        <Button
                                            variant="secondary"
                                            size="md"
                                            icon={<RotateCw size={16} />}
                                            onClick={() => void handleRefresh()}
                                        >
                                            {t('common.retry')}
                                        </Button>
                                    </SongToolbar>
                                    <ListPagerBar
                                        page={safeSongPage}
                                        pageCount={songPageCount}
                                        onChange={setSongPage}
                                    />
                                </div>

                                {recommendStatus === RequestStatus.Pending &&
                                recommendSongs.length === 0 ? (
                                    <StatusPlaceholder status={RequestStatus.Pending} />
                                ) : recommendStatus === RequestStatus.Error &&
                                  recommendSongs.length === 0 ? (
                                    <StatusPlaceholder
                                        status={RequestStatus.Error}
                                        onRetry={() => void handleRefresh()}
                                    />
                                ) : (
                                    <SongTable
                                        data={songSlice}
                                        indexOffset={safeSongPage * 50}
                                        playQueue={
                                            deferredSearch.trim() ? filteredSongs : currentSongs
                                        }
                                        requestStatus={RequestStatus.Done}
                                        enableSelection
                                        statusColumn={(item) => (
                                            <>
                                                <FavoriteButton musicItem={item} size="sm" />
                                                <DownloadButton musicItem={item} size="sm" />
                                            </>
                                        )}
                                        onRowContextMenu={handleRowContextMenu}
                                    />
                                )}
                                {recommendMoreStatus === RequestStatus.Error ? (
                                    <ListFooter
                                        status={recommendMoreStatus}
                                        onRetry={() => void loadRecommendMore()}
                                    />
                                ) : null}
                            </>
                        ) : activeTab === 'likes' ? (
                            <>
                                <div className="p-qq-music__toolbar">
                                    <SongToolbar
                                        searchPlaceholder={t('playlist.sheet_search_placeholder')}
                                        searchValue={searchValue}
                                        onSearchChange={setSearchValue}
                                        onPlayAll={handlePlayAll}
                                        disabled={
                                            !songsReady || (likesDetail?.songs.length ?? 0) === 0
                                        }
                                    >
                                        <span className="p-qq-music__count">
                                            {t('qq.my_likes')}
                                            {' · '}
                                            {likesDetail?.nextOffset == null
                                                ? t('qq.total_count', {
                                                      count: likesDetail?.songs.length ?? 0,
                                                  })
                                                : t('netease.playlist_loading')}
                                        </span>
                                    </SongToolbar>
                                    <ListPagerBar
                                        page={safeSongPage}
                                        pageCount={songPageCount}
                                        onChange={setSongPage}
                                    />
                                </div>
                                {likesDetail?.status === RequestStatus.Pending || !likesDetail ? (
                                    <StatusPlaceholder status={RequestStatus.Pending} />
                                ) : likesDetail.status === RequestStatus.Error ? (
                                    <StatusPlaceholder
                                        status={RequestStatus.Error}
                                        onRetry={() => void loadLikes(userId, 'replace')}
                                    />
                                ) : likesDetail.songs.length === 0 ? (
                                    <StatusPlaceholder
                                        status={RequestStatus.Done}
                                        isEmpty
                                        emptyTitle={t('qq.likes_empty')}
                                    />
                                ) : (
                                    <SongTable
                                        data={songSlice}
                                        indexOffset={safeSongPage * 50}
                                        playQueue={
                                            deferredSearch.trim() ? filteredSongs : currentSongs
                                        }
                                        requestStatus={RequestStatus.Done}
                                        enableSelection
                                        statusColumn={(item) => (
                                            <>
                                                <FavoriteButton musicItem={item} size="sm" />
                                                <DownloadButton musicItem={item} size="sm" />
                                            </>
                                        )}
                                        onRowContextMenu={handleRowContextMenu}
                                    />
                                )}
                                {likesDetail?.loadMoreStatus === RequestStatus.Error ? (
                                    <ListFooter
                                        status={likesDetail.loadMoreStatus}
                                        onRetry={() => void loadLikes(userId, 'append')}
                                    />
                                ) : null}
                            </>
                        ) : playlistDetail ? (
                            <>
                                <div className="p-qq-music__detail-header">
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        icon={<ArrowLeft size={16} />}
                                        onClick={closeDetail}
                                    >
                                        {t('qq.back_to_playlists')}
                                    </Button>
                                    <div className="p-qq-music__detail-title">
                                        <span>{playlistDetail.title}</span>
                                    </div>
                                </div>

                                <div className="p-qq-music__toolbar">
                                    <SongToolbar
                                        searchPlaceholder={t('playlist.sheet_search_placeholder')}
                                        searchValue={searchValue}
                                        onSearchChange={setSearchValue}
                                        onPlayAll={handlePlayAll}
                                        disabled={!songsReady || playlistDetail.songs.length === 0}
                                    >
                                        <span className="p-qq-music__count">
                                            {playlistDetail.nextOffset == null
                                                ? t('qq.total_count', {
                                                      count: playlistDetail.songs.length,
                                                  })
                                                : t('netease.playlist_loading')}
                                        </span>
                                        <Button
                                            variant="secondary"
                                            size="md"
                                            icon={<FolderPlus size={16} />}
                                            onClick={handleAddToSheet}
                                            disabled={playlistDetail.songs.length === 0}
                                        >
                                            {t('playlist.add_to_sheet_menu')}
                                        </Button>
                                        <Button
                                            variant="secondary"
                                            size="md"
                                            icon={<RotateCw size={16} />}
                                            onClick={() => void handleRefresh()}
                                        >
                                            {t('common.retry')}
                                        </Button>
                                    </SongToolbar>
                                    <ListPagerBar
                                        page={safeSongPage}
                                        pageCount={songPageCount}
                                        onChange={setSongPage}
                                    />
                                </div>

                                {detailSongsEmpty ? (
                                    <StatusPlaceholder status={RequestStatus.Pending} />
                                ) : detailSongsError ? (
                                    <StatusPlaceholder
                                        status={RequestStatus.Error}
                                        onRetry={() => void handleRefresh()}
                                    />
                                ) : (
                                    <SongTable
                                        data={songSlice}
                                        indexOffset={safeSongPage * 50}
                                        playQueue={
                                            deferredSearch.trim() ? filteredSongs : currentSongs
                                        }
                                        requestStatus={RequestStatus.Done}
                                        enableSelection
                                        statusColumn={(item) => (
                                            <>
                                                <FavoriteButton musicItem={item} size="sm" />
                                                <DownloadButton musicItem={item} size="sm" />
                                            </>
                                        )}
                                        onRowContextMenu={handleRowContextMenu}
                                    />
                                )}
                                {playlistDetail.status === RequestStatus.Done &&
                                    playlistDetail.nextOffset != null && (
                                        <PageMore
                                            status={playlistDetail.loadMoreStatus}
                                            load={() =>
                                                void loadPlaylistSongs(
                                                    playlistDetail,
                                                    userId,
                                                    'append',
                                                )
                                            }
                                        />
                                    )}
                            </>
                        ) : (
                            <>
                                <div className="p-qq-music__scope-row">
                                    <div className="p-qq-music__scope-chips">
                                        <Chip
                                            label={t('qq.created_playlists')}
                                            active={playlistScope === 'created'}
                                            onClick={() => handleScopeChange('created')}
                                        />
                                        <Chip
                                            label={t('qq.collected_playlists')}
                                            active={playlistScope === 'collected'}
                                            onClick={() => handleScopeChange('collected')}
                                        />
                                    </div>
                                    <div className="p-qq-music__scope-actions">
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            icon={<RotateCw size={14} />}
                                            onClick={() => void handleRefresh()}
                                        >
                                            {t('common.retry')}
                                        </Button>
                                    </div>
                                </div>
                                <div className="p-qq-music__toolbar">
                                    <SongToolbar
                                        hidePlayAll
                                        searchPlaceholder={t('netease.playlist_search')}
                                        searchValue={playlistQuery}
                                        onSearchChange={setPlaylistQuery}
                                    >
                                        <span className="p-qq-music__count">
                                            {playlistNextOffset == null
                                                ? t('qq.playlist_count', {
                                                      count: filteredPlaylists.length,
                                                  })
                                                : t('netease.playlist_loading')}
                                        </span>
                                    </SongToolbar>
                                    <ListPagerBar
                                        page={safeGridPage}
                                        pageCount={gridPageCount}
                                        onChange={setGridPage}
                                    />
                                </div>

                                <MediaGrid
                                    data={playlistSlice}
                                    requestStatus={playlistStatus}
                                    onRetry={() =>
                                        void loadPlaylists(userId, playlistScope, 'replace')
                                    }
                                    onItemClick={openPlaylist}
                                    getSubtitle={playlistSubtitle}
                                    emptyTitle={t('qq.no_playlists')}
                                    emptyIcon={ListMusic}
                                    placeholderIcon={<ListMusic size={28} />}
                                />
                                {playlistStatus === RequestStatus.Done &&
                                    playlistNextOffset != null && (
                                        <PageMore
                                            status={playlistLoadMoreStatus}
                                            load={() =>
                                                void loadPlaylists(userId, playlistScope, 'append')
                                            }
                                        />
                                    )}
                            </>
                        )}
                    </>
                )
            )}
        </div>
    );
}

function PageMore({ status, load }: { status: RequestStatus; load: () => void }) {
    if (status === RequestStatus.Pending || status === RequestStatus.Error) {
        return <ListFooter status={status} onRetry={load} />;
    }
    return null;
}
