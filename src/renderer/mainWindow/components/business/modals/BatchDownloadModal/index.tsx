import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@common/cn';
import { QUALITY_KEYS } from '@common/constant';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import '@renderer/mainWindow/components/ui/CheckboxGroup/index.scss';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import { RadioGroup } from '@renderer/mainWindow/components/ui/RadioGroup';
import { ScrollArea } from '@renderer/mainWindow/components/ui/ScrollArea';
import downloadManager from '@infra/downloadManager/renderer';
import {
    downloadMusicCollection,
    toastCollectionDownload,
} from '@renderer/mainWindow/core/collectionDownload';
import './index.scss';

export interface BatchDownloadModalProps {
    close: () => void;
    folderName: string;
    tracks?: readonly IMusic.IMusicItem[];
    loadTracks?: () => Promise<readonly IMusic.IMusicItem[]>;
}

function downloadedIndexes(tracks: readonly IMusic.IMusicItem[]): Set<number> {
    const downloaded = new Set<number>();
    tracks.forEach((track, index) => {
        if (!track?.platform || track.id == null) return;
        if (downloadManager.isDownloaded({ platform: track.platform, id: String(track.id) })) {
            downloaded.add(index);
        }
    });
    return downloaded;
}

function selectableIndexes(total: number, downloaded: Set<number>): number[] {
    const indexes: number[] = [];
    for (let index = 0; index < total; index += 1) {
        if (!downloaded.has(index)) indexes.push(index);
    }
    return indexes;
}

export default function BatchDownloadModal({
    close,
    folderName,
    tracks,
    loadTracks,
}: BatchDownloadModalProps) {
    const { t } = useTranslation();
    const loadRef = useRef(loadTracks);
    const tracksRef = useRef(tracks);
    const [list, setList] = useState<IMusic.IMusicItem[]>([]);
    const [downloaded, setDownloaded] = useState<Set<number>>(() => new Set());
    const [selected, setSelected] = useState<Set<number>>(() => new Set());
    const [query, setQuery] = useState('');
    const [phase, setPhase] = useState<'loading' | 'ready' | 'error' | 'saving'>('loading');
    const [configuredQuality] = useConfigValue('download.defaultQuality');
    const [quality, setQuality] = useState<IMusic.IQualityKey>(() =>
        configuredQuality && QUALITY_KEYS.includes(configuredQuality)
            ? configuredQuality
            : 'standard',
    );

    useEffect(() => {
        let cancelled = false;
        const apply = (next: readonly IMusic.IMusicItem[]) => {
            const saved = downloadedIndexes(next);
            setList([...next]);
            setDownloaded(saved);
            setSelected(new Set(selectableIndexes(next.length, saved)));
            setPhase('ready');
        };
        const readyTracks = tracksRef.current;
        if (readyTracks) {
            apply(readyTracks);
            return;
        }
        const load = loadRef.current;
        if (!load) {
            apply([]);
            return;
        }
        load()
            .then((next) => {
                if (!cancelled) apply(next);
            })
            .catch(() => {
                if (!cancelled) setPhase('error');
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const keyword = query.trim().toLowerCase();
    const visible = useMemo(() => {
        return list
            .map((track, index) => ({ track, index }))
            .filter(({ track }) => {
                if (!keyword) return true;
                const title = (track.title ?? '').toLowerCase();
                const artist = (track.artist ?? '').toLowerCase();
                return title.includes(keyword) || artist.includes(keyword);
            });
    }, [keyword, list]);

    const selectableCount = list.length - downloaded.size;
    const selectedCount = selected.size;

    const selectVisible = () => {
        setSelected(
            new Set(visible.filter((row) => !downloaded.has(row.index)).map((row) => row.index)),
        );
    };

    const clearSelection = () => {
        setSelected(new Set());
    };

    const toggle = (index: number) => {
        if (downloaded.has(index) || phase === 'saving') return;
        setSelected((current) => {
            const next = new Set(current);
            if (next.has(index)) next.delete(index);
            else next.add(index);
            return next;
        });
    };

    const startDownload = () => {
        if (phase === 'saving' || selectedCount === 0) return;
        const chosen = list.filter((_, index) => selected.has(index));
        setPhase('saving');
        void downloadMusicCollection(chosen, folderName, quality)
            .then((result) => {
                toastCollectionDownload(result.added, result.skipped);
                close();
            })
            .catch(() => {
                toastCollectionDownload(0, 0);
                setPhase('ready');
            });
    };

    return (
        <Modal
            open
            onClose={phase === 'saving' ? () => {} : close}
            title={t('download.batch')}
            subtitle={
                folderName
                    ? `${folderName} · ${t('download.batch_selected', { count: selectedCount, total: selectableCount })}`
                    : t('download.batch_selected', { count: selectedCount, total: selectableCount })
            }
            size="lg"
            closable={phase !== 'saving'}
            closeOnBackdrop={phase !== 'saving'}
            closeOnEscape={phase !== 'saving'}
            footer={
                <>
                    <Button variant="secondary" onClick={close} disabled={phase === 'saving'}>
                        {t('common.cancel')}
                    </Button>
                    <Button
                        variant="primary"
                        onClick={startDownload}
                        disabled={phase !== 'ready' || selectedCount === 0}
                        loading={phase === 'saving'}
                    >
                        {t('download.batch_start', { count: selectedCount })}
                    </Button>
                </>
            }
        >
            <div className="batch-download-modal">
                <div className="batch-download-modal__quality">
                    <span className="batch-download-modal__quality-label">
                        {t('download.batch_quality')}
                    </span>
                    <RadioGroup
                        value={quality}
                        disabled={phase === 'saving'}
                        options={QUALITY_KEYS.map((key) => ({
                            value: key,
                            label: t(`quality.${key}`),
                        }))}
                        onChange={(value) => {
                            if (QUALITY_KEYS.includes(value as IMusic.IQualityKey)) {
                                setQuality(value as IMusic.IQualityKey);
                            }
                        }}
                    />
                </div>
                <div className="batch-download-modal__tools">
                    <Input
                        value={query}
                        placeholder={t('download.batch_search')}
                        onChange={(event) => setQuery(event.target.value)}
                        allowClear
                        onClear={() => setQuery('')}
                    />
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={selectVisible}
                        disabled={phase !== 'ready'}
                    >
                        {t('download.batch_select_all')}
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={clearSelection}
                        disabled={phase !== 'ready' || selectedCount === 0}
                    >
                        {t('download.batch_clear')}
                    </Button>
                </div>
                <ScrollArea className="batch-download-modal__list">
                    {phase === 'loading' ? (
                        <div className="batch-download-modal__hint">
                            {t('download.batch_loading')}
                        </div>
                    ) : null}
                    {phase === 'error' ? (
                        <div className="batch-download-modal__hint">
                            {t('download.batch_failed')}
                        </div>
                    ) : null}
                    {phase === 'ready' && visible.length === 0 ? (
                        <div className="batch-download-modal__hint">
                            {keyword
                                ? t('download.batch_no_match')
                                : t('download.collection_empty')}
                        </div>
                    ) : null}
                    {visible.map(({ track, index }) => {
                        const saved = downloaded.has(index);
                        const checked = selected.has(index);
                        return (
                            <div
                                key={`${track.platform}-${String(track.id)}-${index}`}
                                className={cn(
                                    'batch-download-modal__row',
                                    checked && 'is-checked',
                                    saved && 'is-saved',
                                )}
                                onClick={() => {
                                    if (saved || phase === 'saving') return;
                                    toggle(index);
                                }}
                            >
                                <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={checked}
                                    className="checkbox-group__box"
                                    disabled={saved || phase === 'saving'}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        if (saved || phase === 'saving') return;
                                        toggle(index);
                                    }}
                                >
                                    <svg
                                        className="checkbox-group__check"
                                        viewBox="0 0 12 12"
                                        fill="none"
                                    >
                                        <path
                                            d="M2.5 6L5 8.5L9.5 3.5"
                                            stroke="currentColor"
                                            strokeWidth="1.5"
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                        />
                                    </svg>
                                </button>
                                <span
                                    className="batch-download-modal__title"
                                    title={track.title || t('media.unknown_title')}
                                >
                                    {track.title || t('media.unknown_title')}
                                </span>
                                <span
                                    className="batch-download-modal__artist"
                                    title={
                                        saved
                                            ? t('download.batch_downloaded')
                                            : track.artist || t('media.unknown_artist')
                                    }
                                >
                                    {saved
                                        ? t('download.batch_downloaded')
                                        : track.artist || t('media.unknown_artist')}
                                </span>
                            </div>
                        );
                    })}
                </ScrollArea>
            </div>
        </Modal>
    );
}
