import {
    useState,
    useMemo,
    useDeferredValue,
    useCallback,
    useEffect,
    type MouseEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Download, FolderSearch, Trash2 } from 'lucide-react';
import { RequestStatus } from '@common/constant';
import formatFileSize from '@common/formatFileSize';
import { compositeKey } from '@common/mediaKey';
import appConfig from '@infra/appConfig/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import musicSheet, { useCurrentMusicList, useIsLoadingSheet } from '@infra/musicSheet/renderer';
import { DOWNLOADED_SHEET_ID } from '@infra/musicSheet/common/constant';
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import {
    SongTable,
    type RowInteractionDetail,
    type SongTableExtraColumn,
} from '../../../../components/business/SongTable';
import { SongToolbar } from '../../../../components/ui/SongToolbar';
import { Button } from '../../../../components/ui/Button';
import { showToast } from '../../../../components/ui/Toast';
import { ListFooter } from '../../../../components/ui/ListFooter';
import { StatusPlaceholder } from '../../../../components/ui/StatusPlaceholder';
import { showContextMenu } from '../../../../components/ui/ContextMenu/contextMenuManager';
import { showModal } from '../../../../components/ui/Modal/modalManager';
import './index.scss';

const COMPLETED_COLUMN_WIDTHS = {
    title: '26%',
    artist: '16%',
    album: '28%',
    duration: 64,
    size: 84,
};

/**
 * CompletedTab — 已完成 Tab
 *
 * 基于 SongTable 展示已下载歌曲列表，支持搜索过滤、播放、右键菜单。
 */
export function CompletedTab() {
    const { t } = useTranslation();

    const musicList = useCurrentMusicList();
    const isLoading = useIsLoadingSheet();

    const [searchValue, setSearchValue] = useState('');
    const [checkingFiles, setCheckingFiles] = useState(false);
    const deferredSearchValue = useDeferredValue(searchValue);

    const [loadError, setLoadError] = useState(false);
    const [fileSizes, setFileSizes] = useState<Record<string, number>>({});
    const [downloadRevision, setDownloadRevision] = useState(0);

    useEffect(() => {
        let aborted = false;
        setLoadError(false);
        setSearchValue('');
        musicSheet.openSheet(DOWNLOADED_SHEET_ID).catch(() => {
            if (!aborted) setLoadError(true);
        });
        return () => {
            aborted = true;
        };
    }, []);

    useEffect(
        () =>
            downloadManager.subscribeDownloadChange(() => {
                setDownloadRevision((revision) => revision + 1);
            }),
        [],
    );

    const filteredList = useMemo(() => {
        const raw = deferredSearchValue.trim();
        if (!raw) return musicList;
        const caseSensitive = appConfig.getConfigByKey('playMusic.caseSensitiveInSearch');
        const keyword = caseSensitive ? raw : raw.toLowerCase();
        const normalize = caseSensitive
            ? (s?: string) => s ?? ''
            : (s?: string) => (s ?? '').toLowerCase();
        return musicList.filter(
            (item) =>
                normalize(item.title).includes(keyword) ||
                normalize(item.artist).includes(keyword) ||
                normalize(item.album).includes(keyword),
        );
    }, [musicList, deferredSearchValue]);

    const sizeTargets = useMemo(
        () =>
            filteredList.map((item) => {
                const key = compositeKey(item.platform, String(item.id));
                const path = downloadManager.getDownloadedByKey(key)?.path ?? '';
                return {
                    key,
                    path,
                    sizeKey: path ? `${key}\0${path}` : key,
                };
            }),
        [filteredList, downloadRevision],
    );

    useEffect(() => {
        const targets = sizeTargets.filter((item) => item.path);
        if (targets.length === 0) return;
        let cancelled = false;
        void tauriInvoke<Array<number | null>>('fs_file_sizes', {
            paths: targets.map((item) => item.path),
        })
            .then((sizes) => {
                if (cancelled || !sizes) return;
                const next: Record<string, number> = {};
                targets.forEach((item, index) => {
                    const size = sizes[index];
                    if (typeof size === 'number' && size > 0) next[item.sizeKey] = size;
                });
                setFileSizes(next);
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [sizeTargets]);

    const sizeColumn = useMemo<SongTableExtraColumn[]>(
        () => [
            {
                id: 'size',
                header: t('download.col_size'),
                width: 84,
                align: 'right',
                cellClassName: 'song-table__cell--duration',
                render: (item) => {
                    const key = compositeKey(item.platform, String(item.id));
                    const path = downloadManager.getDownloadedByKey(key)?.path ?? '';
                    const size = path ? fileSizes[`${key}\0${path}`] : undefined;
                    return size ? formatFileSize(size, 1) : '–';
                },
            },
        ],
        [fileSizes, t],
    );

    const handlePlayAll = useCallback(() => {
        if (filteredList.length === 0) return;
        trackPlayer.playMusicWithReplaceQueue(filteredList, {
            fromSheetId: DOWNLOADED_SHEET_ID,
        });
    }, [filteredList]);

    const handleCheckFiles = useCallback(async () => {
        if (checkingFiles || musicList.length === 0) return;
        setCheckingFiles(true);
        try {
            const records = musicList.map((item) => {
                const key = compositeKey(item.platform, String(item.id));
                return {
                    key,
                    platform: item.platform,
                    id: String(item.id),
                    path: downloadManager.getDownloadedByKey(key)?.path ?? '',
                };
            });
            const withPath = records.filter((item) => item.path);
            const sizes = withPath.length
                ? await tauriInvoke<Array<number | null>>('fs_file_sizes', {
                      paths: withPath.map((item) => item.path),
                  })
                : [];
            if (!Array.isArray(sizes) || sizes.length !== withPath.length) {
                throw new Error('file sizes');
            }
            const sizeByKey = new Map<string, number | null>();
            withPath.forEach((item, index) => {
                sizeByKey.set(item.key, sizes?.[index] ?? null);
            });
            const missingKeys = new Set<string>();
            for (const item of records) {
                const size = item.path ? sizeByKey.get(item.key) : null;
                if (typeof size !== 'number') missingKeys.add(item.key);
            }
            const removed = new Set<string>();
            for (const item of records) {
                if (!missingKeys.has(item.key) || removed.has(item.key)) continue;
                removed.add(item.key);
                await downloadManager.removeDownload(item.platform, item.id, false);
            }
            showToast(
                removed.size > 0
                    ? t('download.check_files_removed', { count: removed.size })
                    : t('download.check_files_ok'),
            );
        } catch {
            showToast(t('download.check_files_failed'));
        } finally {
            setCheckingFiles(false);
        }
    }, [checkingFiles, musicList, t]);

    const isSearching = deferredSearchValue.trim().length > 0;

    const handleRowDoubleClick = useCallback(
        ({ item }: RowInteractionDetail) => {
            const behavior = appConfig.getConfigByKey('playMusic.clickMusicList');
            if (behavior === 'replace') {
                if (isSearching) {
                    trackPlayer.playMusicWithReplaceQueue(filteredList, {
                        startItem: item,
                    });
                } else {
                    const list = musicSheet.getCurrentMusicList();
                    trackPlayer.playMusicWithReplaceQueue(list, {
                        startItem: item,
                        fromSheetId: DOWNLOADED_SHEET_ID,
                    });
                }
            } else {
                trackPlayer.playMusic(item as IMusic.IMusicItem);
            }
        },
        [isSearching, filteredList],
    );

    const handleRowContextMenu = useCallback(
        ({ selectedItems }: RowInteractionDetail, e: MouseEvent) => {
            showContextMenu(
                'MusicItemMenu',
                { x: e.clientX, y: e.clientY },
                {
                    musicItems: selectedItems as IMusic.IMusicItem[],
                    sheetId: DOWNLOADED_SHEET_ID,
                },
            );
        },
        [],
    );

    const requestStatus = loadError
        ? RequestStatus.Error
        : isLoading
          ? RequestStatus.Pending
          : RequestStatus.Done;

    const isEmpty = !isLoading && !loadError && musicList.length === 0;

    const handleRetry = useCallback(() => {
        setLoadError(false);
        musicSheet.openSheet(DOWNLOADED_SHEET_ID).catch(() => setLoadError(true));
    }, []);

    return (
        <>
            <div className="p-download__toolbar">
                <SongToolbar
                    searchPlaceholder={t('download.search_placeholder')}
                    searchValue={searchValue}
                    disabled={isEmpty}
                    onSearchChange={setSearchValue}
                    onPlayAll={handlePlayAll}
                >
                    <Button
                        variant="secondary"
                        size="md"
                        icon={<FolderSearch size={16} />}
                        loading={checkingFiles}
                        disabled={isEmpty || checkingFiles}
                        onClick={() => {
                            void handleCheckFiles();
                        }}
                    >
                        {t('download.check_files')}
                    </Button>
                    <Button
                        variant="secondary"
                        size="md"
                        danger
                        icon={<Trash2 size={16} />}
                        disabled={isEmpty}
                        onClick={() => {
                            showModal('DeleteDownloadedModal', { tracks: musicList });
                        }}
                    >
                        {t('download.delete_files')}
                    </Button>
                </SongToolbar>
            </div>

            {isEmpty ? (
                <StatusPlaceholder
                    status={RequestStatus.Done}
                    isEmpty
                    emptyIcon={Download}
                    emptyTitle={t('download.empty_completed')}
                />
            ) : loadError ? (
                <StatusPlaceholder status={RequestStatus.Error} onRetry={handleRetry} />
            ) : (
                <SongTable
                    data={filteredList}
                    requestStatus={requestStatus}
                    onRetry={handleRetry}
                    columnLayoutKey="download-completed-columns:v2"
                    defaultColumnWidths={COMPLETED_COLUMN_WIDTHS}
                    hideColumns={['platform']}
                    extraColumns={sizeColumn}
                    inspectText
                    onRowDoubleClick={handleRowDoubleClick}
                    onRowContextMenu={handleRowContextMenu}
                />
            )}

            {requestStatus === RequestStatus.Done && filteredList.length > 0 && (
                <ListFooter status={RequestStatus.Done} />
            )}
        </>
    );
}
