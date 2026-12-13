import {
    useState,
    useEffect,
    useMemo,
    useRef,
    useDeferredValue,
    useCallback,
    type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
    Radio,
    Sparkles,
    Waves,
    User,
    RotateCw,
    LogOut,
    LogIn,
    FolderPlus,
    ListMusic,
    ArrowLeft,
    Heart,
} from 'lucide-react';
import { RequestStatus } from '@common/constant';
import { isMobileApp } from '@common/runtimePlatform';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import type { INeteasePlaylist } from '@appTypes/infra/neteaseAccount';
import neteaseAccount, { useNeteaseAccountStatus } from '@infra/neteaseAccount/renderer';
import { NETEASE_PLAYLIST_PAGE_SIZE } from '@infra/neteaseAccount/common/core';
import { TabBar, type TabItem } from '../../components/ui/TabBar';
import { SongToolbar } from '../../components/ui/SongToolbar';
import { ListPagerBar } from '../../components/ui/ListPager';
import { SongTable, type RowInteractionDetail } from '../../components/business/SongTable';
import { FavoriteButton } from '../../components/business/FavoriteButton';
import { DownloadButton } from '../../components/business/DownloadButton';
import { Button } from '../../components/ui/Button';
import { ListFooter } from '../../components/ui/ListFooter';
import { MediaGrid } from '../../components/ui/MediaGrid';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import { showContextMenu } from '../../components/ui/ContextMenu/contextMenuManager';
import { showModal } from '../../components/ui/Modal/modalManager';
import { showToast } from '../../components/ui/Toast';
import './index.scss';

type TabKey = 'likes' | 'radar' | 'daily' | 'fm' | 'playlists';
type PlaylistGridItem = INeteasePlaylist & { title: string; platform: string };
type QrPhase = 'waiting' | 'scanned' | 'expired';

function LoginQr({ size, modules }: { size: number; modules: string }) {
    const cells = Array.from({ length: size * size }, (_, index) => modules[index] === '1');
    return (
        <div
            className="p-netease-recommend__qr"
            style={{ gridTemplateColumns: `repeat(${size}, 1fr)` }}
            aria-hidden="true"
        >
            {cells.map((dark, index) => (
                <span key={index} className={dark ? 'is-dark' : undefined} />
            ))}
        </div>
    );
}

interface RadarMeta {
    title?: string;
    description?: string;
    isFallback?: boolean;
}

export default function NeteaseRecommendPage() {
    const { t } = useTranslation();
    const accountStatus = useNeteaseAccountStatus();

    const [activeTab, setActiveTab] = useState<TabKey>('likes');
    const [radarSongs, setRadarSongs] = useState<IMusic.IMusicItem[]>([]);
    const [radarTrackIds, setRadarTrackIds] = useState<string[]>([]);
    const [radarCursor, setRadarCursor] = useState<number | null>(null);
    const [radarMoreStatus, setRadarMoreStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [radarMeta, setRadarMeta] = useState<RadarMeta>({});
    const [dailySongs, setDailySongs] = useState<IMusic.IMusicItem[]>([]);
    const [fmSongs, setFmSongs] = useState<IMusic.IMusicItem[]>([]);
    const [requestStatus, setRequestStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [searchValue, setSearchValue] = useState('');
    const [openedPlaylist, setOpenedPlaylist] = useState<INeteasePlaylist | null>(null);
    const [playlistNonce, setPlaylistNonce] = useState(0);
    const deferredSearch = useDeferredValue(searchValue);
    const [isLoggingIn, setIsLoggingIn] = useState(false);
    const [qrLogin, setQrLogin] = useState<{
        key: string;
        size: number;
        modules: string;
        phase: QrPhase;
    } | null>(null);
    const mobile = isMobileApp();
    // 请求序号：快速切 Tab 时丢弃过期请求的结果，避免旧请求覆盖新状态
    const requestSeqRef = useRef(0);

    const tabItems: TabItem[] = useMemo(
        () => [
            {
                key: 'likes',
                label: t('netease.likes'),
                icon: <Heart size={16} />,
            },
            {
                key: 'radar',
                label: t('netease.radar'),
                icon: <Radio size={16} />,
            },
            {
                key: 'daily',
                label: t('netease.daily'),
                icon: <Sparkles size={16} />,
            },
            {
                key: 'fm',
                label: t('netease.fm'),
                icon: <Waves size={16} />,
            },
            {
                key: 'playlists',
                label: t('netease.playlists'),
                icon: <ListMusic size={16} />,
            },
        ],
        [t],
    );

    const currentSongs =
        activeTab === 'radar' ? radarSongs : activeTab === 'daily' ? dailySongs : fmSongs;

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
    const catalogWindow = usePageWindow(
        filteredSongs,
        SONG_VIEW_PAGE,
        `${activeTab}:${deferredSearch}`,
    );

    const fetchData = useCallback(
        async (tab: TabKey) => {
            if (!accountStatus.connected || tab === 'playlists' || tab === 'likes') return;

            const seq = ++requestSeqRef.current;
            setRequestStatus(RequestStatus.Pending);
            try {
                if (tab === 'radar') {
                    const radarResult = await neteaseAccount.getPrivateRadarSongs();
                    if (seq !== requestSeqRef.current) return;
                    setRadarSongs(radarResult.songs);
                    const trackIds =
                        radarResult.trackIds && radarResult.trackIds.length > 0
                            ? radarResult.trackIds
                            : radarResult.songs.map((item) => String(item.id));
                    setRadarTrackIds(trackIds);
                    const consumed = Math.min(NETEASE_PLAYLIST_PAGE_SIZE, trackIds.length);
                    setRadarCursor(trackIds.length > consumed ? consumed : null);
                    setRadarMoreStatus(RequestStatus.Idle);
                    setRadarMeta({
                        title: radarResult.title,
                        description: radarResult.description,
                        isFallback: radarResult.isFallback,
                    });
                } else if (tab === 'daily') {
                    const songs = await neteaseAccount.getDailyRecommendSongs();
                    if (seq !== requestSeqRef.current) return;
                    setDailySongs(songs);
                } else {
                    const songs = await neteaseAccount.getPrivateFmSongs();
                    if (seq !== requestSeqRef.current) return;
                    setFmSongs(songs);
                }
                setRequestStatus(RequestStatus.Done);
            } catch {
                if (seq !== requestSeqRef.current) return;
                setRequestStatus(RequestStatus.Error);
            }
        },
        [accountStatus.connected],
    );

    const loadRadarMore = useCallback(async () => {
        if (radarCursor == null || radarMoreStatus === RequestStatus.Pending) return;
        const ids = radarTrackIds.slice(radarCursor, radarCursor + NETEASE_PLAYLIST_PAGE_SIZE);
        if (ids.length === 0) {
            setRadarCursor(null);
            return;
        }
        setRadarMoreStatus(RequestStatus.Pending);
        try {
            const items = await neteaseAccount.getPlaylistSongs(ids);
            const next = radarCursor + ids.length;
            setRadarSongs((previous) => [...previous, ...items]);
            setRadarCursor(next < radarTrackIds.length ? next : null);
            setRadarMoreStatus(RequestStatus.Idle);
        } catch {
            setRadarMoreStatus(RequestStatus.Error);
        }
    }, [radarCursor, radarMoreStatus, radarTrackIds]);

    useEffect(() => {
        if (
            activeTab !== 'radar' ||
            radarCursor == null ||
            radarMoreStatus !== RequestStatus.Idle
        ) {
            return;
        }
        void loadRadarMore();
    }, [activeTab, radarCursor, radarMoreStatus, loadRadarMore]);

    useEffect(() => {
        if (accountStatus.connected) {
            if (activeTab !== 'playlists' && activeTab !== 'likes') void fetchData(activeTab);
        } else {
            // 作废进行中的请求，避免退出登录后旧结果回填
            requestSeqRef.current++;
            setRadarSongs([]);
            setRadarTrackIds([]);
            setRadarCursor(null);
            setDailySongs([]);
            setFmSongs([]);
            setOpenedPlaylist(null);
            setRequestStatus(RequestStatus.Idle);
        }
    }, [accountStatus.connected, activeTab, fetchData]);

    // 登录成功后由账号状态广播触发上面的 effect 拉取数据，这里不再手动请求
    const handleLogin = useCallback(async () => {
        if (isLoggingIn) return;
        setIsLoggingIn(true);
        try {
            if (isMobileApp()) {
                const next = await neteaseAccount.startQrLogin();
                setQrLogin({ ...next, phase: 'waiting' });
                return;
            }
            await neteaseAccount.openLogin();
        } catch {
            showToast(t('netease.login_failed'), { type: 'warn' });
        } finally {
            setIsLoggingIn(false);
        }
    }, [isLoggingIn, t]);

    useEffect(() => {
        if (!qrLogin || qrLogin.phase === 'expired') return;
        let stopped = false;
        const timer = window.setInterval(() => {
            void neteaseAccount
                .pollQrLogin(qrLogin.key)
                .then((code) => {
                    if (stopped) return;
                    if (code === 802) {
                        setQrLogin((current) =>
                            current && current.key === qrLogin.key
                                ? { ...current, phase: 'scanned' }
                                : current,
                        );
                    } else if (code === 803) {
                        setQrLogin(null);
                    } else if (code === 800) {
                        setQrLogin((current) =>
                            current && current.key === qrLogin.key
                                ? { ...current, phase: 'expired' }
                                : current,
                        );
                    }
                })
                .catch(() => {});
        }, 2000);
        return () => {
            stopped = true;
            window.clearInterval(timer);
        };
    }, [qrLogin]);

    const handleLogout = useCallback(async () => {
        try {
            await neteaseAccount.logout();
        } catch {
            showToast(t('netease.logout_failed'), { type: 'warn' });
        }
    }, [t]);

    const radarTitle = radarMeta.isFallback
        ? t('netease.radar_fallback_title')
        : radarMeta.title || t('netease.radar');
    const radarDescription = radarMeta.isFallback
        ? t('netease.radar_fallback_desc')
        : radarMeta.description || t('netease.radar_desc');

    const handlePlayAll = useCallback(() => {
        if (filteredSongs.length === 0) return;
        trackPlayer.playMusicWithReplaceQueue(filteredSongs);
    }, [filteredSongs]);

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

    return (
        <div className="p-netease-recommend">
            {/* Header: User / Login Status */}
            <div className="p-netease-recommend__header">
                {accountStatus.connected && accountStatus.profile ? (
                    <>
                        <div className="p-netease-recommend__user">
                            <div className="p-netease-recommend__avatar">
                                {accountStatus.profile.avatarUrl ? (
                                    <img
                                        src={accountStatus.profile.avatarUrl}
                                        alt={
                                            accountStatus.profile.nickname ||
                                            t('netease.default_nickname')
                                        }
                                    />
                                ) : (
                                    <User size={28} />
                                )}
                            </div>
                            <div className="p-netease-recommend__user-info">
                                <div className="p-netease-recommend__user-name-row">
                                    <span className="p-netease-recommend__nickname">
                                        {accountStatus.profile.nickname ||
                                            t('netease.default_nickname')}
                                    </span>
                                    {accountStatus.profile.vipType &&
                                    accountStatus.profile.vipType > 0 ? (
                                        <span className="p-netease-recommend__vip-badge">VIP</span>
                                    ) : null}
                                    <span className="p-netease-recommend__status-tag">
                                        {t('netease.connected_status')}
                                    </span>
                                </div>
                                <div className="p-netease-recommend__user-sub">
                                    <span>{accountStatus.profile.accountHint}</span>
                                    {accountStatus.profile.signature ? (
                                        <span>· {accountStatus.profile.signature}</span>
                                    ) : null}
                                </div>
                            </div>
                        </div>
                        <div className="p-netease-recommend__actions">
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<RotateCw size={14} />}
                                onClick={() => {
                                    if (activeTab === 'playlists' || activeTab === 'likes') {
                                        setOpenedPlaylist(null);
                                        setPlaylistNonce((value) => value + 1);
                                    } else {
                                        void fetchData(activeTab);
                                    }
                                }}
                            >
                                {t('common.retry')}
                            </Button>
                            <Button
                                variant="secondary"
                                size="sm"
                                icon={<LogOut size={14} />}
                                onClick={() => void handleLogout()}
                            >
                                {t('netease.logout')}
                            </Button>
                        </div>
                    </>
                ) : (
                    <div className="p-netease-recommend__unlogged">
                        <div className="p-netease-recommend__unlogged-left">
                            <div className="p-netease-recommend__unlogged-icon">
                                <Radio size={26} />
                            </div>
                            <div className="p-netease-recommend__unlogged-text">
                                <h3>{t('netease.login_tip_title')}</h3>
                                <p>{t('netease.login_tip_desc')}</p>
                            </div>
                        </div>
                        <Button
                            variant="primary"
                            size="md"
                            icon={<LogIn size={16} />}
                            loading={isLoggingIn}
                            onClick={() => void handleLogin()}
                        >
                            {t('netease.login')}
                        </Button>
                    </div>
                )}
            </div>

            {/* Content when not logged in */}
            {!accountStatus.connected ? (
                <div className="p-netease-recommend__empty-card">
                    {qrLogin ? (
                        <>
                            <LoginQr size={qrLogin.size} modules={qrLogin.modules} />
                            <p>
                                {qrLogin.phase === 'scanned'
                                    ? t('netease.qr_scanned')
                                    : qrLogin.phase === 'expired'
                                      ? t('netease.qr_expired')
                                      : t('netease.qr_hint')}
                            </p>
                            <Button
                                variant="primary"
                                size="md"
                                icon={<RotateCw size={16} />}
                                loading={isLoggingIn}
                                onClick={() => void handleLogin()}
                            >
                                {t('netease.qr_refresh')}
                            </Button>
                        </>
                    ) : (
                        <>
                            <Radio
                                size={48}
                                strokeWidth={1.5}
                                color="var(--color-text-secondary)"
                            />
                            <p>{mobile ? t('netease.qr_guide') : t('netease.empty_guide')}</p>
                            <Button
                                variant="primary"
                                size="md"
                                icon={<LogIn size={16} />}
                                loading={isLoggingIn}
                                onClick={() => void handleLogin()}
                            >
                                {t(mobile ? 'netease.qr_start' : 'netease.login_btn')}
                            </Button>
                        </>
                    )}
                </div>
            ) : (
                <>
                    {/* Tabs */}
                    <div className="p-netease-recommend__tabs">
                        <TabBar
                            items={tabItems}
                            activeKey={activeTab}
                            mode="scroll"
                            onChange={(key) => setActiveTab(key as TabKey)}
                        />
                    </div>

                    {activeTab === 'likes' ? (
                        <LikedSongs key={playlistNonce} />
                    ) : activeTab === 'playlists' ? (
                        openedPlaylist ? (
                            <PlaylistSongs
                                key={`${openedPlaylist.id}:${playlistNonce}`}
                                playlist={openedPlaylist}
                                onBack={() => setOpenedPlaylist(null)}
                            />
                        ) : (
                            <AccountPlaylists key={playlistNonce} onPick={setOpenedPlaylist} />
                        )
                    ) : (
                        <>
                            {/* Meta Banner */}
                            <div className="p-netease-recommend__meta-banner">
                                <div>
                                    <span className="p-netease-recommend__meta-title">
                                        {activeTab === 'radar'
                                            ? radarTitle
                                            : activeTab === 'daily'
                                              ? t('netease.daily_recommend_title')
                                              : t('netease.fm_title')}
                                    </span>
                                    <span>
                                        {activeTab === 'radar'
                                            ? radarDescription
                                            : activeTab === 'daily'
                                              ? t('netease.daily_recommend_desc')
                                              : t('netease.fm_desc')}
                                    </span>
                                </div>
                                <span>
                                    {activeTab === 'radar' && radarCursor != null
                                        ? t('netease.loading_progress', {
                                              loaded: currentSongs.length,
                                              total: radarTrackIds.length,
                                          })
                                        : t('netease.total_count', {
                                              count:
                                                  activeTab === 'radar'
                                                      ? radarTrackIds.length || currentSongs.length
                                                      : currentSongs.length,
                                          })}
                                </span>
                            </div>

                            {/* Toolbar */}
                            <div className="p-netease-recommend__toolbar">
                                <SongToolbar
                                    searchPlaceholder={t('playlist.sheet_search_placeholder')}
                                    searchValue={searchValue}
                                    onSearchChange={setSearchValue}
                                    onPlayAll={handlePlayAll}
                                    disabled={
                                        currentSongs.length === 0 ||
                                        (activeTab === 'radar' && radarCursor != null)
                                    }
                                >
                                    <Button
                                        variant="secondary"
                                        size="md"
                                        icon={<FolderPlus size={16} />}
                                        onClick={handleAddToSheet}
                                        disabled={currentSongs.length === 0}
                                    >
                                        {t('playlist.add_to_sheet_menu')}
                                    </Button>
                                    <Button
                                        variant="secondary"
                                        size="md"
                                        icon={<RotateCw size={16} />}
                                        onClick={() => void fetchData(activeTab)}
                                    >
                                        {t('common.retry')}
                                    </Button>
                                </SongToolbar>
                                <ListPagerBar
                                    page={catalogWindow.page}
                                    pageCount={catalogWindow.pageCount}
                                    onChange={catalogWindow.setPage}
                                />
                            </div>

                            {/* Song Table */}
                            {requestStatus === RequestStatus.Pending &&
                            currentSongs.length === 0 ? (
                                <StatusPlaceholder status={RequestStatus.Pending} />
                            ) : requestStatus === RequestStatus.Error &&
                              currentSongs.length === 0 ? (
                                <StatusPlaceholder
                                    status={RequestStatus.Error}
                                    onRetry={() => void fetchData(activeTab)}
                                />
                            ) : (
                                <SongTable
                                    data={catalogWindow.slice}
                                    indexOffset={catalogWindow.page * SONG_VIEW_PAGE}
                                    playQueue={deferredSearch.trim() ? filteredSongs : currentSongs}
                                    requestStatus={RequestStatus.Done}
                                    onRetry={() => void fetchData(activeTab)}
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
                        </>
                    )}
                </>
            )}
        </div>
    );
}

function usePages<T>(
    fetchPage: (
        offset: number,
    ) => Promise<{ items: T[]; nextOffset: number | null; title?: string; description?: string }>,
) {
    const [page, setPage] = useState<{
        items: T[];
        nextOffset: number | null;
        title?: string;
        description?: string;
    }>({
        items: [],
        nextOffset: null,
    });
    const [firstStatus, setFirstStatus] = useState(RequestStatus.Pending);
    const [moreStatus, setMoreStatus] = useState(RequestStatus.Idle);
    const sequence = useRef(0);
    const pending = useRef(false);

    const load = useCallback(
        async (offset: number) => {
            if (pending.current) return;
            pending.current = true;
            const request = ++sequence.current;
            if (offset === 0) {
                setFirstStatus(RequestStatus.Pending);
                setMoreStatus(RequestStatus.Idle);
                setPage({ items: [], nextOffset: null });
            } else {
                setMoreStatus(RequestStatus.Pending);
            }
            try {
                const next = await fetchPage(offset);
                if (sequence.current !== request) return;
                setPage((previous) =>
                    offset === 0
                        ? next
                        : {
                              ...previous,
                              ...next,
                              items: [...previous.items, ...next.items],
                          },
                );
                if (offset === 0) setFirstStatus(RequestStatus.Done);
                setMoreStatus(RequestStatus.Idle);
            } catch {
                if (sequence.current !== request) return;
                if (offset === 0) setFirstStatus(RequestStatus.Error);
                else setMoreStatus(RequestStatus.Error);
            } finally {
                if (sequence.current === request) pending.current = false;
            }
        },
        [fetchPage],
    );

    useEffect(() => {
        void load(0);
        return () => {
            sequence.current += 1;
            pending.current = false;
        };
    }, [load]);

    return { page, firstStatus, moreStatus, load };
}

const PLAYLIST_GRID_PAGE = 24;
const SONG_VIEW_PAGE = 50;

function scrollCatalogToTop() {
    const node = document.querySelector('.l-app-shell__content');
    if (node instanceof HTMLElement) node.scrollTop = 0;
}

function usePageWindow<T>(items: T[], pageSize: number, resetKey: string) {
    const [page, setPage] = useState(0);
    const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
    const safePage = Math.min(page, pageCount - 1);
    const skipScroll = useRef(true);
    useEffect(() => {
        setPage(0);
    }, [resetKey]);
    useEffect(() => {
        if (skipScroll.current) {
            skipScroll.current = false;
            return;
        }
        scrollCatalogToTop();
    }, [safePage]);
    const slice = items.slice(safePage * pageSize, safePage * pageSize + pageSize);
    return { page: safePage, pageCount, slice, setPage };
}

function AccountPlaylists({ onPick }: { onPick: (playlist: INeteasePlaylist) => void }) {
    const { t } = useTranslation();
    const [query, setQuery] = useState('');
    const deferredQuery = useDeferredValue(query);
    const fetchPage = useCallback((offset: number) => neteaseAccount.getUserPlaylists(offset), []);
    const { page, firstStatus, moreStatus, load } = usePages(fetchPage);

    useEffect(() => {
        if (firstStatus !== RequestStatus.Done || page.nextOffset == null) return;
        if (moreStatus === RequestStatus.Pending || moreStatus === RequestStatus.Error) return;
        void load(page.nextOffset);
    }, [firstStatus, moreStatus, page.nextOffset, load]);

    const gridItems = useMemo(() => {
        const keyword = deferredQuery.trim().toLowerCase();
        return page.items
            .filter((item) => {
                if (!keyword) return true;
                return (
                    item.name.toLowerCase().includes(keyword) ||
                    item.creator.toLowerCase().includes(keyword)
                );
            })
            .map((item) => ({
                ...item,
                title: item.name,
                platform: 'wy',
            }));
    }, [deferredQuery, page.items]);
    const playlistWindow = usePageWindow(gridItems, PLAYLIST_GRID_PAGE, deferredQuery);

    return (
        <>
            <div className="p-netease-recommend__toolbar">
                <SongToolbar
                    hidePlayAll
                    searchPlaceholder={t('netease.playlist_search')}
                    searchValue={query}
                    onSearchChange={setQuery}
                >
                    <span className="p-netease-recommend__count">
                        {page.nextOffset == null
                            ? t('netease.playlist_count', { count: gridItems.length })
                            : t('netease.playlist_loading')}
                    </span>
                </SongToolbar>
                <ListPagerBar
                    page={playlistWindow.page}
                    pageCount={playlistWindow.pageCount}
                    onChange={playlistWindow.setPage}
                />
            </div>
            <MediaGrid<PlaylistGridItem>
                data={playlistWindow.slice}
                requestStatus={firstStatus}
                onRetry={() => void load(0)}
                emptyTitle={t('netease.playlist_empty')}
                onItemClick={onPick}
                getSubtitle={(item) =>
                    [
                        item.creator,
                        item.songCount == null
                            ? ''
                            : t('netease.total_count', { count: item.songCount }),
                    ]
                        .filter(Boolean)
                        .join(' · ')
                }
            />
            {moreStatus === RequestStatus.Error ? (
                <ListFooter status={moreStatus} onRetry={() => void load(page.nextOffset ?? 0)} />
            ) : null}
        </>
    );
}

function isLikedPlaylist(playlist: INeteasePlaylist): boolean {
    return (
        playlist.specialType === 5 || playlist.name === '我喜欢的音乐' || playlist.name === '我喜欢'
    );
}

function LikedSongs() {
    const { t } = useTranslation();
    const [playlist, setPlaylist] = useState<INeteasePlaylist | null | undefined>(undefined);
    const [status, setStatus] = useState(RequestStatus.Pending);

    const load = useCallback(async () => {
        setStatus(RequestStatus.Pending);
        setPlaylist(undefined);
        try {
            let offset = 0;
            for (let pageIndex = 0; pageIndex < 40; pageIndex += 1) {
                const page = await neteaseAccount.getUserPlaylists(offset);
                const liked = page.items.find(isLikedPlaylist);
                if (liked) {
                    setPlaylist(liked);
                    setStatus(RequestStatus.Done);
                    return;
                }
                if (page.nextOffset == null) break;
                offset = page.nextOffset;
            }
            setPlaylist(null);
            setStatus(RequestStatus.Done);
        } catch {
            setPlaylist(null);
            setStatus(RequestStatus.Error);
        }
    }, []);

    useEffect(() => {
        void load();
    }, [load]);

    if (status === RequestStatus.Pending || playlist === undefined) {
        return <StatusPlaceholder status={RequestStatus.Pending} />;
    }
    if (status === RequestStatus.Error) {
        return <StatusPlaceholder status={RequestStatus.Error} onRetry={() => void load()} />;
    }
    if (!playlist) {
        return (
            <StatusPlaceholder
                status={RequestStatus.Done}
                isEmpty
                emptyTitle={t('netease.likes_empty')}
            />
        );
    }
    return <PlaylistSongs playlist={playlist} />;
}

function PlaylistSongs({ playlist, onBack }: { playlist: INeteasePlaylist; onBack?: () => void }) {
    const { t } = useTranslation();
    const [searchValue, setSearchValue] = useState('');
    const deferredSearch = useDeferredValue(searchValue);
    const [songs, setSongs] = useState<IMusic.IMusicItem[]>([]);
    const [total, setTotal] = useState(0);
    const [status, setStatus] = useState(RequestStatus.Pending);
    const [reloadKey, setReloadKey] = useState(0);

    useEffect(() => {
        let cancelled = false;
        setStatus(RequestStatus.Pending);
        setSongs([]);
        setTotal(0);
        void (async () => {
            const detail = await neteaseAccount.getPlaylistDetail(playlist.id);
            if (cancelled) return;
            const ids = detail.trackIds;
            setTotal(ids.length);
            const chunks: string[][] = [];
            for (let index = 0; index < ids.length; index += NETEASE_PLAYLIST_PAGE_SIZE) {
                chunks.push(ids.slice(index, index + NETEASE_PLAYLIST_PAGE_SIZE));
            }
            const pages: Array<IMusic.IMusicItem[] | undefined> = new Array(chunks.length);
            let cursor = 0;
            let published = 0;
            const collected: IMusic.IMusicItem[] = [];
            const pull = async () => {
                while (cursor < chunks.length) {
                    const index = cursor;
                    cursor += 1;
                    pages[index] = await neteaseAccount.getPlaylistSongs(chunks[index] ?? []);
                    if (cancelled) return;
                    while (pages[published]) {
                        collected.push(...(pages[published] ?? []));
                        published += 1;
                    }
                    setSongs(collected.slice());
                }
            };
            await Promise.all([pull(), pull(), pull()]);
            if (!cancelled) setStatus(RequestStatus.Done);
        })().catch(() => {
            if (!cancelled) setStatus(RequestStatus.Error);
        });
        return () => {
            cancelled = true;
        };
    }, [playlist.id, reloadKey]);

    const visibleSongs = useMemo(() => {
        const query = deferredSearch.trim().toLowerCase();
        if (!query) return songs;
        return songs.filter(
            (item) =>
                item.title.toLowerCase().includes(query) ||
                (item.artist ?? '').toLowerCase().includes(query) ||
                (item.album ?? '').toLowerCase().includes(query),
        );
    }, [deferredSearch, songs]);
    const songWindow = usePageWindow(visibleSongs, SONG_VIEW_PAGE, deferredSearch);
    const ready = status === RequestStatus.Done;
    const onSongMenu = useCallback(({ selectedItems }: RowInteractionDetail, event: MouseEvent) => {
        showContextMenu(
            'MusicItemMenu',
            { x: event.clientX, y: event.clientY },
            { musicItems: selectedItems as IMusic.IMusicItem[] },
        );
    }, []);

    return (
        <>
            {onBack ? (
                <div className="p-netease-recommend__back">
                    <Button
                        variant="ghost"
                        size="sm"
                        icon={<ArrowLeft size={16} />}
                        onClick={onBack}
                    >
                        {t('netease.back_to_playlists')}
                    </Button>
                </div>
            ) : null}
            <div className="p-netease-recommend__toolbar">
                <SongToolbar
                    searchPlaceholder={t('playlist.sheet_search_placeholder')}
                    searchValue={searchValue}
                    onSearchChange={setSearchValue}
                    onPlayAll={() => {
                        const queue = deferredSearch.trim() ? visibleSongs : songs;
                        if (queue.length) trackPlayer.playMusicWithReplaceQueue(queue);
                    }}
                    disabled={!ready || songs.length === 0}
                >
                    <span className="p-netease-recommend__count">
                        {onBack ? playlist.name : t('netease.likes')}
                        {' · '}
                        {ready
                            ? t('netease.total_count', { count: visibleSongs.length })
                            : t('netease.loading_progress', { loaded: songs.length, total })}
                    </span>
                </SongToolbar>
                <ListPagerBar
                    page={songWindow.page}
                    pageCount={songWindow.pageCount}
                    onChange={songWindow.setPage}
                />
            </div>
            {status === RequestStatus.Error && songs.length === 0 ? (
                <StatusPlaceholder
                    status={RequestStatus.Error}
                    onRetry={() => setReloadKey((value) => value + 1)}
                />
            ) : status === RequestStatus.Pending && songs.length === 0 ? (
                <StatusPlaceholder status={RequestStatus.Pending} />
            ) : (
                <SongTable
                    data={songWindow.slice}
                    indexOffset={songWindow.page * SONG_VIEW_PAGE}
                    playQueue={deferredSearch.trim() ? visibleSongs : songs}
                    requestStatus={RequestStatus.Done}
                    onRetry={() => setReloadKey((value) => value + 1)}
                    enableSelection
                    statusColumn={(item) => (
                        <>
                            <FavoriteButton musicItem={item} size="sm" />
                            <DownloadButton musicItem={item} size="sm" />
                        </>
                    )}
                    onRowContextMenu={onSongMenu}
                />
            )}
        </>
    );
}
