import { useState, useMemo, useCallback, useEffect, type MouseEvent } from 'react';
import { useParams, useLocation, useNavigate } from 'react-router';
import { useTranslation } from 'react-i18next';
import { RequestStatus } from '@common/constant';
import pluginManager from '@infra/pluginManager/renderer';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { SongTable, type RowInteractionDetail } from '../../components/business/SongTable';
import { FavoriteButton } from '../../components/business/FavoriteButton';
import { DownloadButton } from '../../components/business/DownloadButton';
import { SongToolbar } from '../../components/ui/SongToolbar';
import { MediaGrid } from '../../components/ui/MediaGrid';
import { TabBar, type TabItem } from '../../components/ui/TabBar';
import { ListFooter } from '../../components/ui/ListFooter';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import { showContextMenu } from '../../components/ui/ContextMenu/contextMenuManager';
import { albumRoute } from '../../routes';
import { useMagicDownloadUnlocked } from '@renderer/mainWindow/core/magicDownload';
import { CollectButton } from '../../components/business/CollectButton';
import { CollectionDownloadButton } from '../../components/business/CollectionDownloadButton';
import { loadEntireArtistMusic } from '@renderer/mainWindow/core/collectionDownload';
import { ArtistHeader } from './ArtistHeader';
import { useArtistWorks } from './useArtistWorks';
import './index.scss';

/** QQ 歌手详情经常拿不到图，编号本身对应一张固定照片。 */
function tencentArtistPhoto(platform: string, id: string): string {
    if (platform !== 'tx' && !platform.endsWith(':tx')) return '';
    if (!id || /^\d+$/.test(id)) return '';
    return `https://y.gtimg.cn/music/photo_new/T001R500x500M000${id}.jpg`;
}

/**
 * ArtistPage — 作者详情页
 *
 * 路由: /artist/:platform/:id
 * state: { artistItem: IArtist.IArtistItem }
 */
export default function ArtistPage() {
    const { platform, id } = useParams<{ platform: string; id: string }>();
    const location = useLocation();
    const navigate = useNavigate();
    const { t } = useTranslation();

    const tabItems = useMemo<TabItem[]>(
        () => [
            { key: 'music', label: t('media.type_music') },
            { key: 'album', label: t('media.type_album') },
        ],
        [t],
    );

    const originalItem = useMemo<IArtist.IArtistItem>(() => {
        const stateItem = (location.state as { artistItem?: IArtist.IArtistItem })?.artistItem;
        return {
            name: stateItem?.name ?? '',
            avatar: stateItem?.avatar ?? '',
            ...stateItem,
            platform: platform ? decodeURIComponent(platform) : (stateItem?.platform ?? ''),
            id: id ? decodeURIComponent(id) : (stateItem?.id ?? ''),
        };
    }, [platform, id, location.state]);

    const [profile, setProfile] = useState<IArtist.IArtistItem | null>(null);
    useEffect(() => {
        setProfile(null);
        if (originalItem.avatar || !originalItem.name || !originalItem.platform) return;
        let cancelled = false;
        void pluginManager
            .callPluginMethod({
                platform: originalItem.platform,
                method: 'search',
                args: [originalItem.name, 1, 'artist'],
            })
            .then((result) => {
                if (cancelled) return;
                const list = (result?.data ?? []) as IArtist.IArtistItem[];
                const sameId = list.find((item) => String(item.id) === String(originalItem.id));
                const sameName = list.find(
                    (item) =>
                        item.name.trim().toLowerCase() === originalItem.name.trim().toLowerCase(),
                );
                const match = sameId ?? sameName;
                if (match?.avatar || match?.description) setProfile(match);
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
        };
    }, [originalItem.avatar, originalItem.id, originalItem.name, originalItem.platform]);

    // ── Tab 切换 ──
    const [activeTab, setActiveTab] = useState<IArtist.ArtistMediaType>('music');

    // ── 两个 Tab 的 hook 都提到 Page 层，切换时不丢失数据 ──
    const musicWorks = useArtistWorks(originalItem, 'music');
    const albumWorks = useArtistWorks(originalItem, 'album');

    const artist = useMemo<IArtist.IArtistItem>(
        () => ({
            ...originalItem,
            ...profile,
            id: originalItem.id,
            platform: originalItem.platform,
            name: originalItem.name || musicWorks.profile?.name || profile?.name || '',
            avatar:
                originalItem.avatar ||
                musicWorks.profile?.avatar ||
                profile?.avatar ||
                tencentArtistPhoto(originalItem.platform, originalItem.id),
            description:
                originalItem.description ||
                musicWorks.profile?.description ||
                profile?.description ||
                '',
        }),
        [originalItem, profile, musicWorks.profile],
    );

    const activeWorks = activeTab === 'music' ? musicWorks : albumWorks;

    // ── 操作回调 ──
    const handlePlayAll = useCallback(() => {
        if (activeTab !== 'music') return;
        const list = musicWorks.data as IMusic.IMusicItem[];
        if (list.length === 0) return;
        trackPlayer.playMusicWithReplaceQueue(list);
    }, [activeTab, musicWorks.data]);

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

    const handleAlbumClick = useCallback(
        (item: IMusic.IMusicSheetItem) => {
            const albumItem = item as IAlbum.IAlbumItem;
            navigate(albumRoute(albumItem.platform, albumItem.id), {
                state: { albumItem },
            });
        },
        [navigate],
    );
    const albumDownloadUnlocked = useMagicDownloadUnlocked();
    const handleAlbumContextMenu = useCallback(
        (
            item: IMusic.IMusicSheetItem,
            event: { preventDefault: () => void; clientX: number; clientY: number },
        ) => {
            event.preventDefault();
            showContextMenu(
                'AlbumDownloadMenu',
                { x: event.clientX, y: event.clientY },
                { album: item as IAlbum.IAlbumItem },
            );
        },
        [],
    );

    const handleTabChange = (key: string) => {
        setActiveTab(key as IArtist.ArtistMediaType);
    };

    // ── 首次加载占位 ──
    const isFirstLoading =
        activeWorks.requestStatus === RequestStatus.Pending && activeWorks.data.length === 0;
    const isFirstError =
        activeWorks.requestStatus === RequestStatus.Error && activeWorks.data.length === 0;

    return (
        <div className="p-artist">
            <ArtistHeader artist={artist} />

            <div className="p-artist__tabs">
                <TabBar items={tabItems} activeKey={activeTab} onChange={handleTabChange} />
            </div>

            <SongToolbar
                hidePlayAll={activeTab !== 'music'}
                onPlayAll={handlePlayAll}
                disabled={activeTab === 'music' && musicWorks.data.length === 0}
            >
                {activeTab === 'music' ? (
                    <CollectionDownloadButton
                        folderName={artist.name || ''}
                        tracks={
                            musicWorks.isEnd ? (musicWorks.data as IMusic.IMusicItem[]) : undefined
                        }
                        resolveTracks={
                            musicWorks.isEnd ? undefined : () => loadEntireArtistMusic(artist)
                        }
                        disabled={musicWorks.data.length === 0}
                    />
                ) : null}
                <CollectButton
                    kind="artist"
                    starLabel={t('playlist.star_artist')}
                    target={{
                        platform: artist.platform,
                        id: String(artist.id),
                        title: artist.name,
                        artwork: artist.avatar,
                        raw: artist,
                    }}
                />
            </SongToolbar>

            {/* ── 音乐 Tab ── */}
            {activeTab === 'music' && (
                <>
                    {isFirstLoading ? (
                        <StatusPlaceholder status={RequestStatus.Pending} />
                    ) : isFirstError ? (
                        <StatusPlaceholder
                            status={RequestStatus.Error}
                            errorTitle={t('media.artist_load_error')}
                            onRetry={musicWorks.retry}
                        />
                    ) : (
                        <>
                            <SongTable
                                data={musicWorks.data as IMusic.IMusicItem[]}
                                requestStatus={
                                    musicWorks.data.length > 0
                                        ? RequestStatus.Done
                                        : musicWorks.requestStatus
                                }
                                onRetry={musicWorks.retry}
                                enableLoadMore={!musicWorks.isEnd && musicWorks.data.length > 0}
                                loadMoreStatus={musicWorks.requestStatus}
                                onLoadMore={musicWorks.loadMore}
                                onLoadMoreRetry={musicWorks.retry}
                                statusColumn={(item) => (
                                    <>
                                        <FavoriteButton musicItem={item} size="sm" />
                                        <DownloadButton musicItem={item} size="sm" />
                                    </>
                                )}
                                onRowContextMenu={handleRowContextMenu}
                            />
                            {musicWorks.isEnd && musicWorks.data.length > 0 && (
                                <ListFooter status={RequestStatus.Done} />
                            )}
                        </>
                    )}
                </>
            )}

            {/* ── 专辑 Tab ── */}
            {activeTab === 'album' && (
                <div className="p-artist__album-grid">
                    <MediaGrid
                        data={albumWorks.data as IAlbum.IAlbumItem[]}
                        requestStatus={albumWorks.requestStatus}
                        onRetry={albumWorks.retry}
                        onItemClick={handleAlbumClick}
                        onItemContextMenu={
                            albumDownloadUnlocked ? handleAlbumContextMenu : undefined
                        }
                        enableLoadMore={!albumWorks.isEnd && albumWorks.data.length > 0}
                        loadMoreStatus={albumWorks.requestStatus}
                        onLoadMore={albumWorks.loadMore}
                        onLoadMoreRetry={albumWorks.retry}
                        emptyTitle={t('media.artist_empty_albums')}
                    />
                    {albumWorks.isEnd && albumWorks.data.length > 0 && (
                        <ListFooter status={RequestStatus.Done} />
                    )}
                </div>
            )}
        </div>
    );
}
