import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@common/cn';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import '@renderer/mainWindow/components/ui/CheckboxGroup/index.scss';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import { ScrollArea } from '@renderer/mainWindow/components/ui/ScrollArea';
import downloadManager from '@infra/downloadManager/renderer';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import './index.scss';

export interface DeleteDownloadedModalProps {
    close: () => void;
    tracks: readonly IMusic.IMusicItem[];
}

export default function DeleteDownloadedModal({ close, tracks }: DeleteDownloadedModalProps) {
    const { t } = useTranslation();
    const [query, setQuery] = useState('');
    const [selected, setSelected] = useState<Set<number>>(() => new Set());
    const [deleting, setDeleting] = useState(false);

    const visible = useMemo(() => {
        const keyword = query.trim().toLowerCase();
        return tracks
            .map((track, index) => ({ track, index }))
            .filter(({ track }) => {
                if (!keyword) return true;
                return (
                    (track.title ?? '').toLowerCase().includes(keyword) ||
                    (track.artist ?? '').toLowerCase().includes(keyword)
                );
            });
    }, [query, tracks]);

    const selectedCount = selected.size;

    const toggle = (index: number) => {
        setSelected((current) => {
            const next = new Set(current);
            if (next.has(index)) next.delete(index);
            else next.add(index);
            return next;
        });
    };

    const selectVisible = () => {
        setSelected(new Set(visible.map((item) => item.index)));
    };

    const clearSelection = () => {
        setSelected(new Set());
    };

    const deleteSelected = () => {
        const chosen = tracks.filter((_, index) => selected.has(index));
        if (chosen.length === 0 || deleting) return;
        showModal('ConfirmModal', {
            title: t('local_music.confirm_delete_title'),
            message: t('download.delete_confirm', { count: chosen.length }),
            confirmDanger: true,
            onConfirm: async () => {
                setDeleting(true);
                let removed = 0;
                let skipped = 0;
                try {
                    for (const track of chosen) {
                        try {
                            await downloadManager.removeDownload(
                                track.platform,
                                String(track.id),
                                true,
                            );
                            removed += 1;
                        } catch {
                            skipped += 1;
                        }
                    }
                    close();
                    showToast(
                        skipped > 0
                            ? t('download.delete_done_skipped', { count: removed, skipped })
                            : t('download.delete_done', { count: removed }),
                        { type: skipped > 0 ? 'warn' : 'info' },
                    );
                } finally {
                    setDeleting(false);
                }
            },
        });
    };

    return (
        <Modal
            open
            onClose={deleting ? () => {} : close}
            title={t('download.delete_files')}
            subtitle={t('download.batch_selected', { count: selectedCount, total: tracks.length })}
            size="lg"
            closable={!deleting}
            closeOnBackdrop={!deleting}
            closeOnEscape={!deleting}
            footer={
                <>
                    <Button variant="secondary" onClick={close} disabled={deleting}>
                        {t('common.cancel')}
                    </Button>
                    <Button
                        variant="secondary"
                        danger
                        onClick={deleteSelected}
                        disabled={selectedCount === 0 || deleting}
                        loading={deleting}
                    >
                        {t('download.delete_selected', { count: selectedCount })}
                    </Button>
                </>
            }
        >
            <div className="delete-downloaded-modal">
                <div className="delete-downloaded-modal__tools">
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
                        disabled={deleting}
                    >
                        {t('download.batch_select_all')}
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={clearSelection}
                        disabled={deleting || selectedCount === 0}
                    >
                        {t('download.batch_clear')}
                    </Button>
                </div>
                <ScrollArea className="delete-downloaded-modal__list">
                    {visible.length === 0 ? (
                        <div className="delete-downloaded-modal__hint">
                            {query ? t('download.batch_no_match') : t('download.empty_completed')}
                        </div>
                    ) : null}
                    {visible.map(({ track, index }) => {
                        const checked = selected.has(index);
                        const title = track.title || t('media.unknown_title');
                        const artist = track.artist || t('media.unknown_artist');
                        return (
                            <div
                                key={`${track.platform}-${String(track.id)}-${index}`}
                                className={cn(
                                    'delete-downloaded-modal__row',
                                    checked && 'is-checked',
                                )}
                                onClick={() => {
                                    if (!deleting) toggle(index);
                                }}
                            >
                                <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={checked}
                                    className="checkbox-group__box"
                                    disabled={deleting}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        if (!deleting) toggle(index);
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
                                <span className="delete-downloaded-modal__title" title={title}>
                                    {title}
                                </span>
                                <span className="delete-downloaded-modal__artist" title={artist}>
                                    {artist}
                                </span>
                            </div>
                        );
                    })}
                </ScrollArea>
            </div>
        </Modal>
    );
}
