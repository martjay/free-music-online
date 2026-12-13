import React, {
    useRef,
    useMemo,
    useCallback,
    useEffect,
    useState,
    type ReactNode,
    type MouseEvent as ReactMouseEvent,
    type TouchEvent as ReactTouchEvent,
} from 'react';
import { TableVirtuoso, type TableVirtuosoHandle } from 'react-virtuoso';
import {
    DndContext,
    DragOverlay,
    closestCenter,
    PointerSensor,
    useSensor,
    useSensors,
    type DragEndEvent,
    type DragStartEvent,
} from '@dnd-kit/core';
import { SortableContext, useSortable } from '@dnd-kit/sortable';
import { restrictToVerticalAxis } from '@dnd-kit/modifiers';
import { tinykeys } from 'tinykeys';
import { useTranslation } from 'react-i18next';
import { cn } from '@common/cn';
import { RequestStatus } from '@common/constant';
import { useCurrentMusic } from '../../../core/trackPlayer/hooks';
import { ListFooter } from '../../ui/ListFooter';
import { StatusPlaceholder } from '../../ui/StatusPlaceholder';
import './index.scss';
import { isDisliked, parseDislikeRules } from '@common/dislikeRules';
import { compositeKey, isSameMedia, isSameSong } from '@common/mediaKey';
import formatDuration from '@common/formatDuration';
import appConfig from '@infra/appConfig/renderer';
import trackPlayer from '../../../core/trackPlayer';
import { showToast } from '../../ui/Toast';
import { useColumnWidths } from '@renderer/common/hooks/useColumnWidths';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { shortPlatformName } from '@infra/pluginManager/common/pluginIdentity';
import { isMobileApp } from '@common/runtimePlatform';
import {
    createLongPressController,
    type LongPressController,
} from '@renderer/common/hooks/useLongPressContextMenu';
import { AlbumLink, ArtistLinks } from './MediaLinks';

// 同一 id 可能来自不同平台，歌单里也可能有重复行。选中和拖拽都按行区分。
const ROW_KEY_DUP = '\x1e';

function activeRowKey(
    items: Array<{ platform: string; id: string | number; title?: string; artist?: string }>,
    playing: { platform: string; id: string | number; title?: string; artist?: string } | null,
): string | null {
    if (!playing) return null;
    const keys = rowKeysOf(items);
    const exact = items.findIndex((row) => isSameMedia(row, playing));
    if (exact >= 0) return keys[exact] ?? null;
    const similar = items.findIndex((row) => isSameSong(row, playing));
    return similar >= 0 ? (keys[similar] ?? null) : null;
}

function rowKeysOf(items: Array<{ platform: string; id: string | number }>): string[] {
    const counts = new Map<string, number>();
    return items.map((item) => {
        const base = compositeKey(item.platform, String(item.id));
        const seen = counts.get(base) ?? 0;
        counts.set(base, seen + 1);
        return seen === 0 ? base : `${base}${ROW_KEY_DUP}${seen}`;
    });
}

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

/** 可通过 hideColumns 隐藏的列 key */
export type HideableColumn = 'index' | 'artist' | 'album' | 'platform' | 'duration';

export interface SongTableExtraColumn {
    id: string;
    header: ReactNode;
    width?: number | string;
    align?: 'left' | 'center' | 'right';
    cellClassName?: string;
    /** 悬停提示用的全文 */
    textOf?: (item: IMusic.IMusicItemBase) => string;
    render: (item: IMusic.IMusicItemBase, index: number) => ReactNode;
}

/** 行交互事件的上下文信息 */
export interface RowInteractionDetail {
    /** 被交互的那一项 */
    item: IMusic.IMusicItemBase;
    /** 该项在 data 中的索引 */
    index: number;
    /** 当前生效的选中项列表（至少包含 item 自身） */
    selectedItems: IMusic.IMusicItemBase[];
}

export interface SongTableProps {
    /** 歌曲数据列表 */
    data: IMusic.IMusicItemBase[];
    /** 固定行高 (px) @default 48 */
    rowHeight?: number;

    // ── 加载状态 ──
    /** 请求状态 — 直接透传 StatusPlaceholder */
    requestStatus?: RequestStatus;
    /** 首次加载失败时的重试回调（传入后 StatusPlaceholder 展示"重试"按钮） */
    onRetry?: () => void;
    /** 空列表文案，默认「暂无歌曲」 */
    emptyTitle?: string;
    /** 加载失败文案 */
    errorTitle?: string;

    // ── 底部加载更多 ──
    /** 是否启用滚动到底部自动加载 @default false */
    enableLoadMore?: boolean;
    /** 加载更多的状态 */
    loadMoreStatus?: RequestStatus;
    /** 触发加载更多 */
    onLoadMore?: () => void;
    /** 加载更多失败时的重试 */
    onLoadMoreRetry?: () => void;

    // ── 选择 ──
    /** 是否启用键盘多选 (ctrl/shift/ctrl+a) @default false */
    enableSelection?: boolean;
    /** 当前选中项 ID 集合（受控） */
    selectedIds?: Set<string>;
    /** 选中项变更回调 */
    onSelectionChange?: (ids: Set<string>) => void;

    // ── 拖拽排序 ──
    /** 是否启用拖拽排序（整行可拖） @default false */
    enableDragSort?: boolean;
    /**
     * 拖拽完成回调 — 支持多选批量拖拽。
     *
     * @param fromIndices 被拖拽项在原始数组中的索引（升序排列）
     * @param toIndex 目标位置在原始数组中的索引（drop 目标行的当前位置）
     *
     * 消费侧需自行实现 "从 fromIndices 移出、插入到 toIndex 相对位置" 的数组变换。
     */
    onDragSortEnd?: (fromIndices: number[], toIndex: number) => void;

    // ── 交互 ──
    /**
     * 双击行为覆盖。
     * - 不传：读取全局配置 `playMusic.clickMusicList`
     * - `'normal'`：追加到播放队列并播放
     * - `'replace'`：用当前 `data` 替换播放队列
     *
     * 当传入 `onRowDoubleClick` 时，此属性被忽略。
     */
    doubleClickBehavior?: 'normal' | 'replace';
    /** 行点击 */
    onRowClick?: (detail: RowInteractionDetail, e: ReactMouseEvent) => void;
    /**
     * 行双击 — 完全覆盖内置播放行为。
     * 不传时，SongTable 内部根据 `doubleClickBehavior`（或全局配置）自动处理播放。
     */
    onRowDoubleClick?: (detail: RowInteractionDetail, e: ReactMouseEvent) => void;
    /** 行右键菜单 */
    onRowContextMenu?: (detail: RowInteractionDetail, e: ReactMouseEvent) => void;

    // ── 状态列 ──
    /** 状态列渲染器（不传则不显示状态列；传入后在所有列前追加固定宽列） */
    statusColumn?: (item: IMusic.IMusicItemBase, index: number) => ReactNode;
    /** 状态列表头文案 @default undefined */
    statusColumnHeader?: ReactNode;
    /** 状态列宽度 (px) @default 72 */
    statusColumnWidth?: number;

    /** 是否高亮当前播放歌曲 @default true */
    showActiveIndicator?: boolean;

    /** 需要隐藏的列（标题列不可隐藏） */
    hideColumns?: HideableColumn[];
    /** 序号列表头。搜索结果也保留 # */
    showIndexHeader?: boolean;
    /**
     * 序号起点偏移。分页时传入当前页之前的条数，
     * 第二页就从 51 而不是 1 开始。
     */
    indexOffset?: number;
    /**
     * 双击「替换队列播放」时使用的完整列表。
     * 表格本身只渲染当前页时，播放仍从整份歌单里定位被点的那一首。
     */
    playQueue?: readonly IMusic.IMusicItemBase[];

    /**
     * 列宽存在本地的键。标题、歌手、专辑、时长、来源都可以拖右边缘改宽度。
     * 各页面默认共用同一份宽度。
     */
    columnLayoutKey?: string;
    /** 还没拖过时的列宽。数字是像素，字符串是百分比。 */
    defaultColumnWidths?: Record<string, number | string>;
    /** 悬停显示被截断的全文，单击复制该格文字 */
    inspectText?: boolean;
    /** 插在时长列后面的附加列，仅当前表格使用 */
    extraColumns?: SongTableExtraColumn[];

    /** 外部滚动容器元素（不传则自动查找 .l-app-shell__content 或回退到 window） */
    scrollParent?: HTMLElement;
    /** 额外 className */
    className?: string;
}

// ────────────────────────────────────────────────────────────────────────────
// Internal Types
// ────────────────────────────────────────────────────────────────────────────

interface InternalColumn {
    id: string;
    header: ReactNode;
    width?: number | string;
    align?: 'left' | 'center' | 'right';
    cellClassName?: string;
    /** 可拖动列宽 */
    resizable?: boolean;
    /** 悬停与单击复制用的全文 */
    textOf?: (item: IMusic.IMusicItemBase) => string;
    render: (item: IMusic.IMusicItemBase, index: number) => ReactNode;
}

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const DND_MODIFIERS = [restrictToVerticalAxis];
const DEFAULT_ROW_HEIGHT = 48;
/** 全局滚动容器选择器 */
const SCROLL_CONTAINER_SELECTOR = '.l-app-shell__content';

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

// ────────────────────────────────────────────────────────────────────────────
// DraggableTableRow — 拖拽行（memo 化避免非必要渲染）
// ────────────────────────────────────────────────────────────────────────────

interface DraggableTableRowProps {
    id: string;
    isActive: boolean;
    isSelected: boolean;
    isDragEnabled: boolean;
    isDragGhost: boolean;
    rowHeight: number;
    onClick: (e: ReactMouseEvent) => void;
    onDoubleClick: () => void;
    onContextMenu: (e: ReactMouseEvent) => void;
    onTouchStart?: (e: ReactTouchEvent<HTMLTableRowElement>) => void;
    onTouchMove?: (e: ReactTouchEvent<HTMLTableRowElement>) => void;
    onTouchEnd?: (e: ReactTouchEvent<HTMLTableRowElement>) => void;
    onTouchCancel?: (e: ReactTouchEvent<HTMLTableRowElement>) => void;
    className?: string;
    style?: React.CSSProperties;
    children?: ReactNode;
    [key: string]: any;
}

const DraggableTableRow = React.memo(
    function DraggableTableRow({
        id,
        isActive,
        isSelected,
        isDragEnabled,
        isDragGhost,
        rowHeight,
        onClick,
        onDoubleClick,
        onContextMenu,
        onTouchStart,
        onTouchMove,
        onTouchEnd,
        onTouchCancel,
        className: externalClassName,
        style: externalStyle,
        children,
        ...rest
    }: DraggableTableRowProps) {
        const { attributes, listeners, setNodeRef, isDragging, isOver, activeIndex, index } =
            useSortable({
                id,
                disabled: !isDragEnabled,
            });

        // Drop indicator: show on the hovered row (including dragged row itself)
        const dropPosition =
            isOver && !isDragGhost ? (activeIndex < index ? 'below' : 'above') : null;

        return (
            <tr
                ref={setNodeRef}
                {...rest}
                {...attributes}
                {...listeners}
                className={cn(
                    'song-table__row',
                    isActive && 'is-active',
                    isSelected && 'is-selected',
                    isDragging && 'is-dragging',
                    isDragGhost && 'is-drag-ghost',
                    dropPosition === 'above' && 'is-drop-above',
                    dropPosition === 'below' && 'is-drop-below',
                    externalClassName,
                )}
                style={{
                    ...externalStyle,
                    height: rowHeight,
                }}
                onClick={onClick}
                onDoubleClick={onDoubleClick}
                onContextMenu={onContextMenu}
                onTouchStart={onTouchStart}
                onTouchMove={onTouchMove}
                onTouchEnd={onTouchEnd}
                onTouchCancel={onTouchCancel}
            >
                {children}
            </tr>
        );
    },
    (prev, next) =>
        prev.id === next.id &&
        prev.isActive === next.isActive &&
        prev.isSelected === next.isSelected &&
        prev.isDragEnabled === next.isDragEnabled &&
        prev.isDragGhost === next.isDragGhost &&
        prev.rowHeight === next.rowHeight &&
        prev.className === next.className,
);

// ────────────────────────────────────────────────────────────────────────────
// DragOverlayContent — 拖拽时仅显示多选计数 badge
// ────────────────────────────────────────────────────────────────────────────

function DragOverlayContent({ dragCount }: { dragCount: number }) {
    if (dragCount <= 1) return null;
    return <span className="song-table__drag-count-badge">{dragCount}</span>;
}

// ────────────────────────────────────────────────────────────────────────────
// SongTable — 主组件
// ────────────────────────────────────────────────────────────────────────────

/**
 * SongTable — 歌曲虚拟列表表格（业务组件）
 *
 * 基于 react-virtuoso TableVirtuoso，支持全局滚动、多选拖拽排序、
 * Ctrl/Shift 多选、右键菜单、滚动加载更多、可选状态列。
 *
 * 固定列：序号 (40px) | 标题 (auto) | 歌手 (18%) | 专辑 (22%) | 时长 (80px) | 来源 (120px)
 * 可通过 hideColumns 隐藏部分列；标题列始终可见。
 * 当前播放高亮通过内部 useCurrentMusic() 自动判断。
 *
 * 性能要点：
 *   - virtuosoComponents 仅依赖 colGroup / enableDragSort / rowHeight（稳定值）
 *   - 频繁变化的 data / selectedIds / currentMusic / handlers 全部通过 ref 传递
 *   - fixedHeaderContent / itemContent 仅依赖 columns（列定义极少变化）
 *   - Ctrl+A 通过 tinykeys 绑定到容器 DOM，精简键盘处理
 *
 * 设计稿还原（像素级）：
 *   font: --text-body-size (14px), table-layout fixed
 *   行默认色: --color-text-secondary (灰)
 *   标题列: --color-text-primary (白), --font-weight-medium (500)
 *   表头: --text-caption-size (12px), --color-text-secondary, --font-weight-normal,
 *         border-bottom 1px --color-border-subtle, py-12 px-16
 *   行: px-16, hover bg-surface, fast transition, height 48px
 *   激活行: --color-text-brand (覆盖全行)
 *   选中行: --color-bg-surface-raised
 *   状态列: 72px, 两图标 16×16 gap-8
 *   来源badge: --text-badge-size (10px), white/40, border white/10, px-8 py-2, rounded-sm
 */
export function SongTable({
    data,
    rowHeight = DEFAULT_ROW_HEIGHT,
    requestStatus,
    onRetry,
    emptyTitle,
    errorTitle,
    enableLoadMore = false,
    loadMoreStatus,
    onLoadMore,
    onLoadMoreRetry,
    enableSelection = false,
    selectedIds: externalSelectedIds,
    onSelectionChange,
    enableDragSort = false,
    onDragSortEnd,
    doubleClickBehavior,
    onRowClick: externalOnRowClick,
    onRowDoubleClick: externalOnRowDoubleClick,
    onRowContextMenu: externalOnRowContextMenu,
    statusColumn,
    statusColumnHeader,
    statusColumnWidth = 56,
    showActiveIndicator = true,
    hideColumns = appConfig.getConfigByKey('normal.musicListHideColumns'),
    showIndexHeader = true,
    indexOffset = 0,
    playQueue,
    columnLayoutKey = 'song-table-columns:v1',
    defaultColumnWidths,
    extraColumns,
    inspectText = false,
    scrollParent: externalScrollParent,
    className,
}: SongTableProps) {
    const { t } = useTranslation();
    const { widths: savedWidths, onResizeStart } = useColumnWidths(columnLayoutKey ?? '');
    const copyTimerRef = useRef<number | null>(null);
    const longPressRef = useRef<LongPressController | null>(null);
    if (!longPressRef.current) {
        longPressRef.current = createLongPressController();
    }
    useEffect(() => () => longPressRef.current?.cancel(), []);
    const currentMusic = useCurrentMusic();
    const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
    const virtuosoRef = useRef<TableVirtuosoHandle>(null);

    const scrollParent = useMemo(() => {
        if (externalScrollParent) {
            return externalScrollParent;
        }
        const el = document.querySelector(SCROLL_CONTAINER_SELECTOR) as HTMLElement | null;
        return el ?? undefined;
    }, [externalScrollParent]);

    const [dislikeRules] = useConfigValue('playMusic.dislikeRules');
    const visibleData = useMemo(() => {
        const index = parseDislikeRules(dislikeRules);
        if (index.titles.size === 0 && index.artists.size === 0 && index.pairs.size === 0) {
            return data;
        }
        return data.filter((item) => !isDisliked(item, index));
    }, [data, dislikeRules]);

    useEffect(() => {
        const node = scrollParent;
        if (!node) return;
        const key = `song-table-scroll:${window.location.pathname}`;
        try {
            const saved = Number(sessionStorage.getItem(key) ?? '0');
            if (saved > 0) node.scrollTop = saved;
        } catch {
            // 隐私模式里 sessionStorage 可能不可用
        }
        const onScroll = () => {
            try {
                sessionStorage.setItem(key, String(node.scrollTop));
            } catch {
                // 写失败就放弃记住位置
            }
        };
        node.addEventListener('scroll', onScroll, { passive: true });
        return () => node.removeEventListener('scroll', onScroll);
    }, [scrollParent]);

    // ── 内部选中态（非受控模式） ──
    const [internalSelectedIds, setInternalSelectedIds] = useState<Set<string>>(new Set());
    const selectedIds = externalSelectedIds ?? internalSelectedIds;
    const setSelectedIds = useCallback(
        (next: Set<string>) => {
            if (onSelectionChange) {
                onSelectionChange(next);
            } else {
                setInternalSelectedIds(next);
            }
        },
        [onSelectionChange],
    );

    // ── Shift 多选锚点 ──
    const lastClickIndexRef = useRef<number>(-1);

    // ── 频繁变化值存入 ref，避免 virtuosoComponents 依赖频繁重建 ──
    const dataRef = useRef(visibleData);
    dataRef.current = visibleData;
    const sourceDataRef = useRef(data);
    sourceDataRef.current = data;
    const rowKeysRef = useRef<string[]>([]);
    rowKeysRef.current = rowKeysOf(visibleData);
    const activeRowKeyRef = useRef<string | null>(null);
    activeRowKeyRef.current = activeRowKey(visibleData, currentMusic);
    const selectedIdsRef = useRef(selectedIds);
    selectedIdsRef.current = selectedIds;
    const handleRowClickRef = useRef<typeof handleRowClick>(null!);
    const externalOnRowDoubleClickRef = useRef(externalOnRowDoubleClick);
    externalOnRowDoubleClickRef.current = externalOnRowDoubleClick;
    const doubleClickBehaviorRef = useRef(doubleClickBehavior);
    doubleClickBehaviorRef.current = doubleClickBehavior;
    const playQueueRef = useRef(playQueue);
    playQueueRef.current = playQueue;
    const handleRowContextMenuRef = useRef<typeof handleRowContextMenu>(null!);

    // ── statusColumn ref（避免 memo/callback 依赖函数引用频繁重建） ──
    const statusColumnRef = useRef(statusColumn);
    statusColumnRef.current = statusColumn;
    const hasStatusColumn = !!statusColumn;

    // ── 多选拖拽状态 ──
    const [activeDragId, setActiveDragId] = useState<string | null>(null);
    const activeDragIdRef = useRef(activeDragId);
    activeDragIdRef.current = activeDragId;

    // ── 构建列定义 ──
    // NOTE: 按内容（而非引用）稳定化 hideColumns，防止消费侧传入字面量数组时
    // 每次渲染产生新引用，导致 columns → colGroup → virtuosoComponents 级联重建，
    // 行 DOM 被销毁重建后浏览器无法在同一元素上触发 dblclick。
    const hideColumnsKey = (hideColumns ?? []).join(',');
    const mobileLayout = isMobileApp();
    const tableRowHeight = mobileLayout ? Math.max(rowHeight, 56) : rowHeight;
    const hideSet = useMemo(() => {
        const set = new Set(hideColumns ?? []);
        if (mobileLayout) {
            set.add('index');
            set.add('album');
            set.add('duration');
            set.add('platform');
            set.add('artist');
        }
        return set;
    }, [hideColumnsKey, mobileLayout]);

    const columns = useMemo<InternalColumn[]>(() => {
        const cols: InternalColumn[] = [];

        if (!hideSet.has('index')) {
            cols.push({
                id: 'index',
                header: showIndexHeader ? '#' : '',
                width: 40,
                align: 'center',
                cellClassName: 'song-table__cell--index',
                render: (_item, index) => indexOffset + index + 1,
            });
        }

        // 标题列始终可见
        cols.push({
            id: 'title',
            header: t('media.title'),
            width: mobileLayout ? undefined : defaultColumnWidths?.title,
            cellClassName: 'song-table__cell--title',
            resizable: !mobileLayout,
            textOf: (item) =>
                mobileLayout && item.artist
                    ? `${item.title ?? ''} · ${item.artist}`
                    : (item.title ?? ''),
            render: (item) =>
                mobileLayout ? (
                    <span className="song-table__mobile-title">
                        <span className="song-table__mobile-title-name">{item.title}</span>
                        {item.artist ? (
                            <span className="song-table__mobile-title-artist">{item.artist}</span>
                        ) : null}
                    </span>
                ) : (
                    item.title
                ),
        });

        if (!hideSet.has('artist')) {
            cols.push({
                id: 'artist',
                header: t('media.artist'),
                width: defaultColumnWidths?.artist ?? '18%',
                cellClassName: 'song-table__cell--artist',
                resizable: true,
                textOf: (item) => item.artist ?? '',
                render: (item) => <ArtistLinks item={item} />,
            });
        }

        if (!hideSet.has('album')) {
            cols.push({
                id: 'album',
                header: t('media.album'),
                width: defaultColumnWidths?.album ?? '22%',
                cellClassName: 'song-table__cell--album',
                resizable: true,
                textOf: (item) => item.album ?? '',
                render: (item) => <AlbumLink item={item} />,
            });
        }

        if (!hideSet.has('duration')) {
            cols.push({
                id: 'duration',
                header: t('media.duration'),
                width: defaultColumnWidths?.duration ?? 80,
                align: 'right',
                cellClassName: 'song-table__cell--duration',
                resizable: true,
                render: (item) => formatDuration(item.duration),
            });
        }

        if (extraColumns) {
            for (const column of extraColumns) {
                cols.push({
                    id: column.id,
                    header: column.header,
                    width: defaultColumnWidths?.[column.id] ?? column.width,
                    align: column.align,
                    cellClassName: column.cellClassName,
                    resizable: true,
                    textOf: column.textOf,
                    render: column.render,
                });
            }
        }

        if (!hideSet.has('platform')) {
            cols.push({
                id: 'platform',
                header: t('media.platform'),
                width: defaultColumnWidths?.platform ?? 120,
                cellClassName: 'song-table__cell--platform',
                resizable: true,
                textOf: (item) => shortPlatformName(item.platform),
                render: (item) => (
                    <span className="song-table__platform-badge">
                        {shortPlatformName(item.platform)}
                    </span>
                ),
            });
        }

        return cols;
    }, [hideSet, t, defaultColumnWidths, extraColumns, showIndexHeader, indexOffset, mobileLayout]);

    // ── colgroup（控制列宽） ──
    const colGroup = useMemo(
        () => (
            <colgroup>
                {hasStatusColumn && (
                    <col key="__status" style={{ width: `${statusColumnWidth}px` }} />
                )}
                {columns.map((col) => {
                    const width = mobileLayout ? col.width : (savedWidths[col.id] ?? col.width);
                    return (
                        <col
                            key={col.id}
                            data-col={col.id}
                            style={
                                width != null
                                    ? {
                                          width: typeof width === 'number' ? `${width}px` : width,
                                      }
                                    : undefined
                            }
                        />
                    );
                })}
            </colgroup>
        ),
        [columns, hasStatusColumn, statusColumnWidth, savedWidths, mobileLayout],
    );

    // ── 外部回调 ref（避免 useCallback 依赖外部函数引用） ──
    const externalOnRowClickRef = useRef(externalOnRowClick);
    externalOnRowClickRef.current = externalOnRowClick;
    const externalOnRowContextMenuRef = useRef(externalOnRowContextMenu);
    externalOnRowContextMenuRef.current = externalOnRowContextMenu;
    const onDragSortEndRef = useRef(onDragSortEnd);
    onDragSortEndRef.current = onDragSortEnd;
    const loadMoreStatusRef = useRef(loadMoreStatus);
    loadMoreStatusRef.current = loadMoreStatus;
    const onLoadMoreRetryRef = useRef(onLoadMoreRetry);
    onLoadMoreRetryRef.current = onLoadMoreRetry;

    // ── 辅助：根据 selectedIds 从 data 中解析出选中项列表 ──
    const resolveSelectedItems = useCallback((ids: Set<string>): IMusic.IMusicItemBase[] => {
        const items = dataRef.current;
        const keys = rowKeysOf(items);
        return items.filter((_, index) => ids.has(keys[index]));
    }, []);
    const resolveSelectedItemsRef = useRef(resolveSelectedItems);
    resolveSelectedItemsRef.current = resolveSelectedItems;

    // ── 行点击选中逻辑 ──
    const handleRowClick = useCallback(
        (item: IMusic.IMusicItemBase, index: number, e: ReactMouseEvent) => {
            let nextIds: Set<string>;
            if (enableSelection) {
                const id = rowKeysOf(dataRef.current)[index];
                if (e.ctrlKey || e.metaKey) {
                    // Ctrl+Click: toggle 单个
                    nextIds = new Set(selectedIdsRef.current);
                    if (nextIds.has(id)) {
                        nextIds.delete(id);
                    } else {
                        nextIds.add(id);
                    }
                    lastClickIndexRef.current = index;
                } else if (e.shiftKey && lastClickIndexRef.current >= 0) {
                    // Shift+Click: 范围选中
                    const start = Math.min(lastClickIndexRef.current, index);
                    const end = Math.max(lastClickIndexRef.current, index);
                    // Ctrl+Shift: 追加到现有选区；Shift 单独: 替换
                    nextIds =
                        e.ctrlKey || e.metaKey
                            ? new Set(selectedIdsRef.current)
                            : new Set<string>();
                    const keys = rowKeysOf(dataRef.current);
                    for (let i = start; i <= end; i++) {
                        nextIds.add(keys[i]);
                    }
                } else {
                    // 普通点击: 单选
                    nextIds = new Set([id]);
                    lastClickIndexRef.current = index;
                }
            } else {
                nextIds = new Set([rowKeysOf(dataRef.current)[index]]);
                lastClickIndexRef.current = index;
            }
            selectedIdsRef.current = nextIds;
            setSelectedIds(nextIds);
            externalOnRowClickRef.current?.(
                { item, index, selectedItems: resolveSelectedItems(nextIds) },
                e,
            );
        },
        [enableSelection, setSelectedIds, resolveSelectedItems],
    );
    handleRowClickRef.current = handleRowClick;

    // ── 右键选中 ──
    const handleRowContextMenu = useCallback(
        (item: IMusic.IMusicItemBase, index: number, e: ReactMouseEvent) => {
            if (externalOnRowContextMenuRef.current) {
                e.preventDefault();
            }

            const rowKey = rowKeysOf(dataRef.current)[index];
            let effectiveIds: Set<string>;
            if (selectedIdsRef.current.has(rowKey)) {
                // 右键项已在选区内 → 保留多选
                effectiveIds = selectedIdsRef.current;
            } else {
                // 右键项不在选区内 → 只选中这一行，避免相同 id 的其他行被一起带上
                effectiveIds = new Set([rowKey]);
                selectedIdsRef.current = effectiveIds;
                setSelectedIds(effectiveIds);
                lastClickIndexRef.current = index;
            }
            externalOnRowContextMenuRef.current?.(
                { item, index, selectedItems: resolveSelectedItems(effectiveIds) },
                e,
            );
        },
        [setSelectedIds, resolveSelectedItems],
    );
    handleRowContextMenuRef.current = handleRowContextMenu;

    // ── Ctrl+A 全选（tinykeys 绑定到容器 DOM） ──
    useEffect(() => {
        if (!containerEl || !enableSelection) return;

        return tinykeys(containerEl, {
            '$mod+a': (e) => {
                e.preventDefault();
                setSelectedIds(new Set(rowKeysOf(dataRef.current)));
            },
        });
    }, [enableSelection, setSelectedIds, containerEl]);

    // ── DnD ──
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
    const sortableIds = useMemo(() => rowKeysOf(visibleData), [visibleData]);

    const handleDragStart = useCallback(
        (event: DragStartEvent) => {
            longPressRef.current?.cancel();
            const activeId = String(event.active.id);
            setActiveDragId(activeId);

            // 如果拖拽项不在选中集合中，先选中它
            if (enableSelection && !selectedIdsRef.current.has(activeId)) {
                setSelectedIds(new Set([activeId]));
            }
        },
        [enableSelection, setSelectedIds],
    );

    const handleDragEnd = useCallback((event: DragEndEvent) => {
        setActiveDragId(null);

        const { active, over } = event;
        if (!over || active.id === over.id) return;

        const currentData = dataRef.current;
        const keys = rowKeysOf(currentData);
        const overIndex = keys.findIndex((key) => key === String(over.id));
        if (overIndex === -1) return;

        // 收集被拖拽的项索引（选中集合或仅拖拽项）
        const draggedIds = selectedIdsRef.current.has(String(active.id))
            ? selectedIdsRef.current
            : new Set([String(active.id)]);

        const fromIndices = keys
            .map((key, i) => (draggedIds.has(key) ? i : -1))
            .filter((i) => i !== -1)
            .sort((a, b) => a - b);

        const source = sourceDataRef.current;
        const toSourceIndex = (visibleIndex: number) => {
            if (currentData === source) return visibleIndex;
            const item = currentData[visibleIndex];
            if (!item) return -1;
            return source.findIndex((row) => row.platform === item.platform && row.id === item.id);
        };
        const mappedFrom = fromIndices
            .map(toSourceIndex)
            .filter((index) => index >= 0)
            .sort((a, b) => a - b);
        const mappedTo = toSourceIndex(overIndex);

        if (mappedFrom.length > 0 && mappedTo >= 0) {
            onDragSortEndRef.current?.(mappedFrom, mappedTo);
        }
    }, []);

    const handleDragCancel = useCallback(() => {
        setActiveDragId(null);
    }, []);

    // 当前拖拽项信息（DragOverlay 使用）
    const activeDragItem = useMemo(() => {
        if (!activeDragId) return null;
        const index = rowKeysOf(visibleData).indexOf(activeDragId);
        return index >= 0 ? visibleData[index] : null;
    }, [activeDragId, visibleData]);

    // ── 加载更多 ──
    const handleEndReached = useCallback(() => {
        if (loadMoreStatusRef.current === RequestStatus.Pending) return;
        onLoadMore?.();
    }, [onLoadMore]);

    // ── Virtuoso: 表头 ──
    const fixedHeaderContent = useCallback(
        () => (
            <tr className="song-table__header-row">
                {hasStatusColumn && (
                    <th
                        key="__status"
                        className="song-table__header-cell song-table__header-cell--status"
                    >
                        {statusColumnHeader}
                    </th>
                )}
                {columns.map((col) => (
                    <th
                        key={col.id}
                        className={cn(
                            'song-table__header-cell',
                            col.id === 'index' && 'song-table__header-cell--index',
                            col.id === 'title' && 'song-table__header-cell--title',
                            col.id === 'artist' && 'song-table__header-cell--artist',
                            col.id === 'album' && 'song-table__header-cell--album',
                            col.id === 'duration' && 'song-table__header-cell--duration',
                            col.id === 'platform' && 'song-table__header-cell--platform',
                            col.align && `song-table__header-cell--${col.align}`,
                        )}
                    >
                        {col.header}
                        {columnLayoutKey && col.resizable && (
                            <span
                                className="song-table__resize"
                                onMouseDown={(event) => onResizeStart(event, col.id)}
                            />
                        )}
                    </th>
                ))}
            </tr>
        ),
        [columns, hasStatusColumn, statusColumnHeader, columnLayoutKey, onResizeStart],
    );

    // ── Virtuoso: 单元格内容 ──
    const itemContent = useCallback(
        (index: number, item: IMusic.IMusicItemBase) => (
            <>
                {statusColumnRef.current && (
                    <td key="__status" className="song-table__cell song-table__cell--status">
                        <div className="song-table__cell-content">
                            {statusColumnRef.current(item, index)}
                        </div>
                    </td>
                )}
                {columns.map((col) => {
                    const fullText = (col.textOf?.(item) ?? '').trim();
                    return (
                        <td
                            key={col.id}
                            className={cn(
                                'song-table__cell',
                                col.align && `song-table__cell--${col.align}`,
                                col.cellClassName,
                            )}
                        >
                            <div
                                className={cn(
                                    'song-table__cell-content',
                                    inspectText && fullText && 'is-copyable',
                                )}
                                title={fullText || undefined}
                                onClick={
                                    inspectText && fullText
                                        ? (event) => {
                                              event.stopPropagation();
                                              const text = fullText;
                                              if (copyTimerRef.current != null) {
                                                  window.clearTimeout(copyTimerRef.current);
                                              }
                                              copyTimerRef.current = window.setTimeout(() => {
                                                  copyTimerRef.current = null;
                                                  void navigator.clipboard.writeText(text).then(
                                                      () => showToast(t('common.copied')),
                                                      () => showToast(t('common.copied')),
                                                  );
                                              }, 220);
                                          }
                                        : undefined
                                }
                                onDoubleClick={() => {
                                    if (copyTimerRef.current != null) {
                                        window.clearTimeout(copyTimerRef.current);
                                        copyTimerRef.current = null;
                                    }
                                }}
                            >
                                {col.render(item, index)}
                            </div>
                        </td>
                    );
                })}
            </>
        ),
        [columns, inspectText, t],
    );

    // ── Virtuoso: components（仅依赖稳定值，ref 读取最新状态） ──
    const virtuosoComponents = useMemo(() => {
        const Table: React.FC<React.TableHTMLAttributes<HTMLTableElement>> = (props) => (
            <table className="song-table__table" {...props}>
                {colGroup}
                {props.children}
            </table>
        );

        // 覆盖 react-virtuoso 默认的 sticky thead，让表头跟随内容滚动
        const TableHead = React.forwardRef<
            HTMLTableSectionElement,
            React.HTMLAttributes<HTMLTableSectionElement>
        >((props, ref) => (
            <thead ref={ref} {...props} style={{ ...props.style, position: 'relative' }} />
        ));
        TableHead.displayName = 'SongTableHead';

        const TableRow = (trProps: any) => {
            const index = trProps['data-item-index'] as number;
            const item = dataRef.current[index];
            if (!item) return <tr {...trProps} />;

            const rowKey = rowKeysRef.current[index];
            const isActive =
                showActiveIndicator && rowKey != null && rowKey === activeRowKeyRef.current;
            const isSelected = rowKey != null && selectedIdsRef.current.has(rowKey);

            const onClick = (e: ReactMouseEvent) => handleRowClickRef.current(item, index, e);
            const onDblClick = (e: ReactMouseEvent) => {
                if (externalOnRowDoubleClickRef.current) {
                    const selectedItems = resolveSelectedItemsRef.current(selectedIdsRef.current);
                    externalOnRowDoubleClickRef.current({ item, index, selectedItems }, e);
                } else {
                    const behavior =
                        doubleClickBehaviorRef.current ??
                        appConfig.getConfigByKey('playMusic.clickMusicList');
                    if (behavior === 'replace') {
                        const queued = playQueueRef.current;
                        trackPlayer.playMusicWithReplaceQueue(
                            queued && queued.length > 0
                                ? (queued as IMusic.IMusicItem[])
                                : dataRef.current,
                            { startItem: item },
                        );
                    } else {
                        trackPlayer.playMusic(item as IMusic.IMusicItem);
                    }
                }
            };
            const onCtxMenu = (e: ReactMouseEvent) =>
                handleRowContextMenuRef.current(item, index, e);
            const onTouchStart = (e: ReactTouchEvent<HTMLTableRowElement>) => {
                if (!externalOnRowContextMenuRef.current) return;
                longPressRef.current?.start(
                    e,
                    (synthEvent) => {
                        const list = dataRef.current;
                        const pressed = list[index];
                        let resolvedIndex =
                            pressed && pressed.id === item.id && pressed.platform === item.platform
                                ? index
                                : list.findIndex(
                                      (d) => d.id === item.id && d.platform === item.platform,
                                  );
                        if (resolvedIndex < 0) resolvedIndex = index;
                        const resolvedItem = list[resolvedIndex] ?? item;
                        handleRowContextMenuRef.current(resolvedItem, resolvedIndex, synthEvent);
                    },
                    { ignoreInteractiveChildren: true },
                );
            };
            const onTouchMove = (e: ReactTouchEvent<HTMLTableRowElement>) => {
                longPressRef.current?.move(e);
            };
            const onTouchEnd = () => {
                longPressRef.current?.cancel();
            };
            const onTouchCancel = () => {
                longPressRef.current?.cancel();
            };

            if (enableDragSort) {
                // 多选拖拽中，被拖拽的其他选中项显示为 ghost
                const dragId = activeDragIdRef.current;
                const isDragGhost =
                    dragId != null &&
                    dragId !== rowKey &&
                    selectedIdsRef.current.has(dragId) &&
                    isSelected;

                return (
                    <DraggableTableRow
                        {...trProps}
                        id={rowKey}
                        isActive={isActive}
                        isSelected={isSelected}
                        isDragEnabled
                        isDragGhost={isDragGhost}
                        rowHeight={tableRowHeight}
                        onClick={onClick}
                        onDoubleClick={onDblClick}
                        onContextMenu={onCtxMenu}
                        onTouchStart={onTouchStart}
                        onTouchMove={onTouchMove}
                        onTouchEnd={onTouchEnd}
                        onTouchCancel={onTouchCancel}
                    />
                );
            }

            return (
                <tr
                    {...trProps}
                    className={cn(
                        'song-table__row',
                        isActive && 'is-active',
                        isSelected && 'is-selected',
                        trProps.className,
                    )}
                    style={{ ...trProps.style, height: tableRowHeight }}
                    onClick={onClick}
                    onDoubleClick={onDblClick}
                    onContextMenu={onCtxMenu}
                    onTouchStart={onTouchStart}
                    onTouchMove={onTouchMove}
                    onTouchEnd={onTouchEnd}
                    onTouchCancel={onTouchCancel}
                />
            );
        };

        return { Table, TableHead, TableRow };
    }, [colGroup, enableDragSort, tableRowHeight, showActiveIndicator]);

    const totalColumnCount = columns.length + (statusColumn ? 1 : 0);

    // ── 底部 Footer ──
    const FooterComponent = useMemo(() => {
        if (!enableLoadMore) return undefined;
        return function TableFoot() {
            return (
                <tfoot>
                    <tr>
                        <td colSpan={totalColumnCount}>
                            <ListFooter
                                status={loadMoreStatusRef.current ?? RequestStatus.Done}
                                onRetry={onLoadMoreRetryRef.current}
                            />
                        </td>
                    </tr>
                </tfoot>
            );
        };
    }, [enableLoadMore, totalColumnCount]);

    // ── 合并 virtuoso components（稳定引用） ──
    const finalComponents = useMemo(
        () => ({
            ...virtuosoComponents,
            ...(FooterComponent ? { TableFoot: FooterComponent } : {}),
        }),
        [virtuosoComponents, FooterComponent],
    );

    // ── 空态 / 加载态：直接透传 StatusPlaceholder ──
    if (data.length === 0 && requestStatus != null && requestStatus !== RequestStatus.Idle) {
        return (
            <StatusPlaceholder
                status={requestStatus}
                isEmpty={requestStatus === RequestStatus.Done}
                emptyTitle={emptyTitle ?? t('media.no_songs')}
                errorTitle={errorTitle}
                onRetry={onRetry}
            />
        );
    }

    // ── 渲染虚拟表格 ──
    const table = (
        <div
            ref={setContainerEl}
            className={cn('song-table', className)}
            tabIndex={enableSelection ? 0 : undefined}
        >
            <TableVirtuoso
                ref={virtuosoRef}
                data={visibleData}
                customScrollParent={scrollParent}
                useWindowScroll={!scrollParent}
                fixedHeaderContent={mobileLayout ? undefined : fixedHeaderContent}
                fixedItemHeight={tableRowHeight}
                increaseViewportBy={320}
                itemContent={itemContent}
                endReached={enableLoadMore && onLoadMore ? handleEndReached : undefined}
                components={finalComponents}
            />
        </div>
    );

    if (enableDragSort) {
        return (
            <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                modifiers={DND_MODIFIERS}
                onDragStart={handleDragStart}
                onDragEnd={handleDragEnd}
                onDragCancel={handleDragCancel}
            >
                <SortableContext items={sortableIds}>{table}</SortableContext>
                <DragOverlay dropAnimation={null}>
                    {activeDragItem && (
                        <DragOverlayContent
                            dragCount={selectedIds.has(activeDragId!) ? selectedIds.size : 1}
                        />
                    )}
                </DragOverlay>
            </DndContext>
        );
    }

    return table;
}

export default SongTable;
