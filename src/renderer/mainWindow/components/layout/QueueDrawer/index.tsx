// ============================================================================
// QueueDrawer — 播放队列抽屉
// ============================================================================
//
// 布局组件，从右侧滑入，展示当前播放队列。
// 使用 react-virtuoso 虚拟化列表以支持上万首歌曲。
// 打开时自动滚动到正在播放的歌曲。
//
// 状态驱动: jotai atom (queueDrawerState.ts)
// 基础组件: ui/Drawer (提供面板框架、动画、遮罩、键盘关闭)

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAtomValue } from 'jotai/react';
import { Virtuoso } from 'react-virtuoso';
import { X, Play, ListMusic } from 'lucide-react';
import { cn } from '@common/cn';
import { isMobileApp } from '@common/runtimePlatform';
import { useLongPressContextMenu } from '@renderer/common/hooks/useLongPressContextMenu';
import { shortPlatformName } from '@infra/pluginManager/common/pluginIdentity';
import { isSameMedia } from '@common/mediaKey';
import { isRadioBrowserMedia } from '@common/radioBrowser';
import type { IMusicItemSlim } from '@appTypes/infra/musicSheet';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { useCurrentMusic, useMusicQueue } from '@renderer/mainWindow/core/trackPlayer/hooks';
import Drawer from '../../ui/Drawer';
import { queueDrawerOpenAtom, closeQueueDrawer } from './queueDrawerState';
import './index.scss';
import { showContextMenu } from '../../ui/ContextMenu/contextMenuManager';
import { showModal } from '../../ui/Modal/modalManager';
import { PLAY_QUEUE_SHEET_ID } from '@infra/musicSheet/common/constant';
import { DownloadButton } from '../../business/DownloadButton';

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const ITEM_HEIGHT = 48;

// ────────────────────────────────────────────────────────────────────────────
// QueueItemRow (memoized)
// ────────────────────────────────────────────────────────────────────────────

interface QueueItemRowProps {
    item: IMusicItemSlim;
    index: number;
    isActive: boolean;
    isSelected: boolean;
    onPlay: (index: number) => void;
    onSelect: (index: number, event: React.MouseEvent) => void;
    onRemove: (item: IMusicItemSlim, index: number, bulk: boolean) => void;
    onContextMenu: (item: IMusicItemSlim, index: number, event: React.MouseEvent) => void;
}

const QueueItemRow = React.memo(function QueueItemRow({
    item,
    index,
    isActive,
    isSelected,
    onPlay,
    onSelect,
    onRemove,
    onContextMenu,
}: QueueItemRowProps) {
    const { t } = useTranslation();
    const mobile = isMobileApp();
    const handleDoubleClick = useCallback(() => onPlay(index), [onPlay, index]);
    const handlePlayClick = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            onPlay(index);
        },
        [onPlay, index],
    );

    const handleClick = useCallback(
        (e: React.MouseEvent) => {
            if ((e.target as HTMLElement).closest('button')) return;
            if (mobile) {
                onPlay(index);
                return;
            }
            onSelect(index, e);
        },
        [mobile, onPlay, onSelect, index],
    );

    const handleContextMenu = useCallback(
        (e: React.MouseEvent) => {
            e.preventDefault();
            if (!isRadioBrowserMedia(item)) onContextMenu(item, index, e);
        },
        [onContextMenu, item, index],
    );

    const handleRemoveClick = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            onRemove(item, index, false);
        },
        [onRemove, item, index],
    );

    const longPressHandlers = useLongPressContextMenu(handleContextMenu, {
        disabled: isRadioBrowserMedia(item),
        ignoreInteractiveChildren: true,
    });

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onPlay(index);
            }
            if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault();
                onRemove(item, index, true);
            }
        },
        [onPlay, onRemove, index, item],
    );

    return (
        <div
            className={cn(
                'l-queue-drawer__item',
                isActive && 'is-active',
                isSelected && 'is-selected',
            )}
            style={{ height: ITEM_HEIGHT }}
            onClick={handleClick}
            onDoubleClick={handleDoubleClick}
            onContextMenu={handleContextMenu}
            onKeyDown={handleKeyDown}
            {...longPressHandlers}
            tabIndex={0}
            role="option"
            aria-selected={isSelected}
            aria-current={isActive ? 'true' : undefined}
        >
            {/* Active indicator bar */}
            {isActive && <div className="l-queue-drawer__active-bar" />}

            {/* Index / Equalizer */}
            <div className="l-queue-drawer__item-index">
                {isActive ? (
                    <div className="l-queue-drawer__equalizer">
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--1" />
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--2" />
                        <span className="l-queue-drawer__eq-bar l-queue-drawer__eq-bar--3" />
                    </div>
                ) : (
                    <>
                        <span className="l-queue-drawer__item-num">{index + 1}</span>
                        <button
                            type="button"
                            className="l-queue-drawer__item-play"
                            title={t('playback.play')}
                            aria-label={t('playback.play')}
                            onClick={handlePlayClick}
                        >
                            <Play size={12} />
                        </button>
                    </>
                )}
            </div>

            {/* Track info */}
            <div className="l-queue-drawer__item-info">
                <div className="l-queue-drawer__item-title">{item.title}</div>
                <div className="l-queue-drawer__item-meta">
                    <span className="l-queue-drawer__item-artist">{item.artist}</span>
                    <span className="l-queue-drawer__item-source">
                        {isRadioBrowserMedia(item)
                            ? t('radio.live')
                            : shortPlatformName(item.platform)}
                    </span>
                </div>
            </div>

            {!isRadioBrowserMedia(item) && (
                <DownloadButton
                    musicItem={item}
                    size="sm"
                    selectQuality
                    menuWhenDownloaded
                    className="l-queue-drawer__item-download"
                />
            )}

            {/* Remove button */}
            <button
                className="l-queue-drawer__item-remove"
                onClick={handleRemoveClick}
                title={t('playback.remove_from_queue')}
                aria-label={t('playback.remove_item', { title: item.title })}
                type="button"
            >
                <X size={12} />
            </button>
        </div>
    );
});

// ────────────────────────────────────────────────────────────────────────────
// Virtuoso 自定义 List 容器（避免裸 div 选择器耐合 Virtuoso 内部 DOM）
// ────────────────────────────────────────────────────────────────────────────

const VirtuosoList = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    (props, ref) => (
        <div ref={ref} {...props} className={cn(props.className, 'l-queue-drawer__list-inner')} />
    ),
);
VirtuosoList.displayName = 'VirtuosoList';

const virtuosoComponents = { List: VirtuosoList };

// ────────────────────────────────────────────────────────────────────────────
// QueueDrawer
// ────────────────────────────────────────────────────────────────────────────

/**
 * QueueDrawer
 * @layer layout
 *
 * 右侧滑出的播放队列抽屉。
 * - 使用 Virtuoso 虚拟滚动渲染队列列表
 * - 高亮当前播放项并自动滚动到视口
 * - 支持多选、Ctrl+A 全选、单曲移除和清空队列
 */
export default function QueueDrawer() {
    const { t } = useTranslation();
    const open = useAtomValue(queueDrawerOpenAtom);
    const queue = useMusicQueue();
    const currentMusic = useCurrentMusic();
    const panelRef = useRef<HTMLDivElement>(null);
    const queueRef = useRef(queue);
    queueRef.current = queue;
    const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
    const selectedRef = useRef(selectedIds);
    selectedRef.current = selectedIds;
    const lastIndexRef = useRef(-1);

    useEffect(() => {
        selectedRef.current = new Set();
        lastIndexRef.current = -1;
        setSelectedIds(new Set());
    }, [queue]);

    useEffect(() => {
        if (!open) {
            selectedRef.current = new Set();
            lastIndexRef.current = -1;
            setSelectedIds(new Set());
            return;
        }
        const frame = requestAnimationFrame(() => {
            panelRef.current?.focus({ preventScroll: true });
        });
        return () => cancelAnimationFrame(frame);
    }, [open]);

    // 计算当前播放的索引
    const activeIndex = useMemo(() => {
        if (!currentMusic) return -1;
        return queue.findIndex((item) => isSameMedia(item, currentMusic));
    }, [queue, currentMusic]);

    // Drawer 使用 AnimatePresence，关闭时 Virtuoso 会卸载；
    // 重新打开时 Virtuoso 重新挂载，initialTopMostItemIndex 自然生效。
    const initialTopMostItemIndex = useMemo(
        () => (activeIndex >= 0 ? { index: activeIndex, align: 'center' as const } : 0),
        [activeIndex],
    );

    // ── Handlers ──
    const handlePlay = useCallback((index: number) => {
        trackPlayer.playIndex(index);
    }, []);

    const handleSelect = useCallback((index: number, event: React.MouseEvent) => {
        const current = selectedRef.current;
        let next: Set<number>;
        if (event.ctrlKey || event.metaKey) {
            next = new Set(current);
            if (next.has(index)) next.delete(index);
            else next.add(index);
            lastIndexRef.current = index;
        } else if (event.shiftKey && lastIndexRef.current >= 0) {
            const start = Math.min(lastIndexRef.current, index);
            const end = Math.max(lastIndexRef.current, index);
            next = new Set();
            for (let i = start; i <= end; i++) next.add(i);
        } else {
            next = new Set([index]);
            lastIndexRef.current = index;
        }
        selectedRef.current = next;
        setSelectedIds(next);
    }, []);

    const handleRemove = useCallback((item: IMusicItemSlim, index: number, bulk: boolean) => {
        const ids = selectedRef.current;
        if (bulk && ids.has(index) && ids.size > 1) {
            const picked = queueRef.current.filter((_, row) => ids.has(row));
            void trackPlayer.removeMusic(picked);
            return;
        }
        void trackPlayer.removeMusic(item);
    }, []);

    const handleContextMenu = useCallback(
        (item: IMusicItemSlim, index: number, e: React.MouseEvent) => {
            let ids = selectedRef.current;
            if (!ids.has(index)) {
                ids = new Set([index]);
                selectedRef.current = ids;
                setSelectedIds(ids);
                lastIndexRef.current = index;
            }
            const picked = queueRef.current.filter((_, row) => ids.has(row));
            showContextMenu(
                'MusicItemMenu',
                {
                    x: e.clientX,
                    y: e.clientY,
                },
                {
                    musicItems: picked.length > 0 ? picked : item,
                    sheetId: PLAY_QUEUE_SHEET_ID,
                },
            );
        },
        [],
    );

    const handlePanelKeyDown = useCallback((event: React.KeyboardEvent) => {
        if (event.key.toLowerCase() !== 'a' || event.altKey) return;
        if (!event.ctrlKey && !event.metaKey) return;
        const target = event.target;
        if (
            target instanceof HTMLElement &&
            target.closest('input, textarea, [contenteditable="true"]')
        ) {
            return;
        }
        event.preventDefault();
        const next = new Set<number>();
        for (let i = 0; i < queueRef.current.length; i++) next.add(i);
        selectedRef.current = next;
        lastIndexRef.current = next.size > 0 ? 0 : -1;
        setSelectedIds(next);
    }, []);

    const handleClear = useCallback(() => {
        trackPlayer.reset();
    }, []);

    const handleCreateSheet = useCallback(() => {
        const songs = queue.filter((item) => !isRadioBrowserMedia(item));
        if (songs.length === 0) return;
        showModal('CreateSheetModal', { initMusicItems: songs });
    }, [queue]);

    // ── Virtuoso: itemContent ──
    const itemContent = useCallback(
        (index: number, item: IMusicItemSlim) => (
            <QueueItemRow
                item={item}
                index={index}
                isActive={index === activeIndex}
                isSelected={selectedIds.has(index)}
                onPlay={handlePlay}
                onSelect={handleSelect}
                onRemove={handleRemove}
                onContextMenu={handleContextMenu}
            />
        ),
        [activeIndex, selectedIds, handlePlay, handleSelect, handleRemove, handleContextMenu],
    );

    // ── Header（覆盖 Drawer 默认 header） ──
    const header = useMemo(
        () => (
            <div className="l-queue-drawer__header">
                <div className="l-queue-drawer__header-left">
                    <h3 className="l-queue-drawer__title">{t('playback.queue_title')}</h3>
                    {queue.length > 0 && (
                        <span className="l-queue-drawer__count">
                            {t('playback.queue_count', { count: queue.length })}
                        </span>
                    )}
                </div>
                <div className="l-queue-drawer__header-right">
                    {queue.some((item) => !isRadioBrowserMedia(item)) && (
                        <button
                            className="l-queue-drawer__clear-btn"
                            onClick={handleCreateSheet}
                            type="button"
                        >
                            {t('playlist.create_sheet')}
                        </button>
                    )}
                    {queue.length > 0 && (
                        <button
                            className="l-queue-drawer__clear-btn"
                            onClick={handleClear}
                            type="button"
                        >
                            {t('playback.clear_queue')}
                        </button>
                    )}
                    <button
                        className="l-queue-drawer__close-btn"
                        onClick={closeQueueDrawer}
                        type="button"
                        aria-label={t('playback.close_queue')}
                    >
                        <X size={14} />
                    </button>
                </div>
            </div>
        ),
        [queue, handleClear, handleCreateSheet, t],
    );

    return (
        <Drawer
            open={open}
            onClose={closeQueueDrawer}
            closable={false}
            showOverlay={false}
            closeOnClickOutside
            className="l-queue-drawer"
        >
            <div
                ref={panelRef}
                className="l-queue-drawer__panel"
                tabIndex={-1}
                onKeyDown={handlePanelKeyDown}
            >
                {/* Custom header — Drawer closable=false, 我们自己画 header */}
                {header}

                {/* Divider */}
                <div className="l-queue-drawer__divider" />

                {/* Body */}
                {queue.length === 0 ? (
                    <div className="l-queue-drawer__empty">
                        <ListMusic
                            size={48}
                            strokeWidth={1.5}
                            className="l-queue-drawer__empty-icon"
                        />
                        <div className="l-queue-drawer__empty-title">
                            {t('playback.queue_empty_title')}
                        </div>
                        <div className="l-queue-drawer__empty-desc">
                            {t('playback.queue_empty_desc')}
                        </div>
                    </div>
                ) : (
                    <Virtuoso
                        data={queue}
                        initialTopMostItemIndex={initialTopMostItemIndex}
                        fixedItemHeight={ITEM_HEIGHT}
                        itemContent={itemContent}
                        components={virtuosoComponents}
                        className="l-queue-drawer__list"
                        role="listbox"
                        aria-label={t('playback.queue_list_label')}
                        aria-multiselectable="true"
                    />
                )}
            </div>
        </Drawer>
    );
}
