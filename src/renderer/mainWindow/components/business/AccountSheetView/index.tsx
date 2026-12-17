import { useCallback, useEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, FolderPlus, Heart } from 'lucide-react';
import { RequestStatus } from '@common/constant';
import musicSheet, { useIsSheetStarred } from '@infra/musicSheet/renderer';
import { MusicSheetHeader } from '../../ui/MusicSheetHeader';
import { SongToolbar } from '../../ui/SongToolbar';
import { ListPagerBar } from '../../ui/ListPager';
import { SongTable, type RowInteractionDetail } from '../SongTable';
import { FavoriteButton } from '../FavoriteButton';
import { DownloadButton } from '../DownloadButton';
import { Button } from '../../ui/Button';
import { CollectionDownloadButton } from '../CollectionDownloadButton';
import { StatusPlaceholder } from '../../ui/StatusPlaceholder';
import { showModal } from '../../ui/Modal/modalManager';
import './index.scss';

export interface AccountSheetViewProps {
    sheet: IMusic.IMusicSheetItem;
    onBack?: () => void;
    backLabel?: string;
    songs: IMusic.IMusicItem[];
    pageSongs: IMusic.IMusicItem[];
    page: number;
    pageCount: number;
    pageSize: number;
    onPageChange: (page: number) => void;
    searchValue: string;
    onSearchChange: (value: string) => void;
    onPlayAll: () => void;
    /** 整张列表已经取完，收藏时才写入完整曲目 */
    songsReady: boolean;
    status: RequestStatus;
    onRetry?: () => void;
    emptyTitle?: string;
    /** 我喜欢：不显示大封面，标题和曲目数放在同一行 */
    compact?: boolean;
    playQueue: readonly IMusic.IMusicItem[];
    onRowContextMenu: (detail: RowInteractionDetail, event: MouseEvent) => void;
    footer?: ReactNode;
}

export function AccountSheetView({
    sheet,
    onBack,
    backLabel,
    songs,
    pageSongs,
    page,
    pageCount,
    pageSize,
    onPageChange,
    searchValue,
    onSearchChange,
    onPlayAll,
    songsReady,
    status,
    onRetry,
    emptyTitle,
    compact = false,
    playQueue,
    onRowContextMenu,
    footer,
}: AccountSheetViewProps) {
    const { t } = useTranslation();
    const isStarred = useIsSheetStarred(sheet);
    const songsRef = useRef(songs);
    const sheetRef = useRef(sheet);
    songsRef.current = songs;
    sheetRef.current = sheet;

    const saveTracks = useCallback(async () => {
        const item = sheetRef.current;
        const tracks = songsRef.current;
        if (!songsReady || tracks.length === 0 || !item.platform || !item.id) return;
        await musicSheet.saveStarredSheetMusic(item, tracks, true);
    }, [songsReady]);

    useEffect(() => {
        if (!isStarred) return;
        void saveTracks();
    }, [isStarred, saveTracks, sheet.platform, sheet.id, songs.length]);

    const handleToggleStar = useCallback(() => {
        const item = sheetRef.current;
        if (isStarred) {
            void musicSheet.unstarMusicSheet(item);
            return;
        }
        void (async () => {
            await musicSheet.starMusicSheet(item);
            await saveTracks();
        })();
    }, [isStarred, saveTracks]);

    const handleAddToSheet = useCallback(() => {
        if (songs.length === 0) return;
        showModal('AddMusicToSheetModal', { musicItems: songs });
    }, [songs]);

    const showPlaceholder = songs.length === 0 && status !== RequestStatus.Done;

    return (
        <div className="account-sheet">
            {onBack ? (
                <div className="account-sheet__back">
                    <Button
                        variant="ghost"
                        size="sm"
                        icon={<ArrowLeft size={16} />}
                        onClick={onBack}
                    >
                        {backLabel}
                    </Button>
                </div>
            ) : null}
            {compact ? (
                <div className="account-sheet__compact">
                    <h2 className="account-sheet__compact-title">{sheet.title}</h2>
                    {sheet.worksNum != null ? (
                        <span className="account-sheet__compact-count">
                            {t('media.works_count', { count: sheet.worksNum })}
                        </span>
                    ) : null}
                </div>
            ) : (
                <MusicSheetHeader musicSheet={sheet} />
            )}
            <div className="account-sheet__toolbar">
                <SongToolbar
                    searchPlaceholder={t('playlist.sheet_search_placeholder')}
                    searchValue={searchValue}
                    onSearchChange={onSearchChange}
                    onPlayAll={onPlayAll}
                    disabled={!songsReady || songs.length === 0}
                >
                    <Button
                        variant="secondary"
                        size="md"
                        icon={<FolderPlus size={16} />}
                        onClick={handleAddToSheet}
                        disabled={songs.length === 0}
                    >
                        {t('playlist.add_to_sheet_menu')}
                    </Button>
                    <CollectionDownloadButton
                        folderName={sheet.title || ''}
                        tracks={songs}
                        disabled={!songsReady || songs.length === 0}
                    />
                    <Button
                        className="always-enabled"
                        variant="secondary"
                        size="md"
                        icon={
                            <Heart
                                size={16}
                                color={isStarred ? 'var(--color-favorite)' : 'currentColor'}
                                fill={isStarred ? 'var(--color-favorite)' : 'none'}
                            />
                        }
                        onClick={handleToggleStar}
                    >
                        {isStarred ? t('playlist.unstar') : t('playlist.star')}
                    </Button>
                </SongToolbar>
                <ListPagerBar page={page} pageCount={pageCount} onChange={onPageChange} />
            </div>
            {showPlaceholder ? (
                <StatusPlaceholder status={status} onRetry={onRetry} isEmpty={false} />
            ) : songs.length === 0 ? (
                <StatusPlaceholder
                    status={RequestStatus.Done}
                    isEmpty
                    emptyTitle={emptyTitle}
                    onRetry={onRetry}
                />
            ) : (
                <SongTable
                    data={pageSongs}
                    indexOffset={page * pageSize}
                    playQueue={playQueue}
                    requestStatus={RequestStatus.Done}
                    onRetry={onRetry}
                    enableSelection
                    statusColumn={(item) => (
                        <>
                            <FavoriteButton musicItem={item} size="sm" />
                            <DownloadButton musicItem={item} size="sm" />
                        </>
                    )}
                    onRowContextMenu={onRowContextMenu}
                />
            )}
            {footer}
        </div>
    );
}
