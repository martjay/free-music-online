import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@common/cn';
import './index.scss';

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

export interface ContextMenuItemDef {
    /** 唯一标识 */
    id: string;
    /** 菜单项标签 */
    label: string;
    /** 前置图标（ReactNode，如 <SvgIcon name="xxx" /> 或 lucide icon） */
    icon?: ReactNode;
    /** 是否为危险操作项（hover 时红色） */
    danger?: boolean;
    /** 是否禁用 */
    disabled?: boolean;
    /** 点击回调 */
    onClick?: () => void;
}

export interface ContextMenuSeparator {
    type: 'separator';
}

export type ContextMenuEntry = ContextMenuItemDef | ContextMenuSeparator;

export interface ContextMenuPosition {
    x: number;
    y: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Sub-components
// ────────────────────────────────────────────────────────────────────────────

/** 菜单项 */
function ContextMenuItem({
    icon,
    label,
    danger = false,
    disabled = false,
    onClick,
}: Omit<ContextMenuItemDef, 'id'>) {
    const classNames = cn(
        'context-menu__item',
        danger && 'context-menu__item--danger',
        disabled && 'is-disabled',
    );

    return (
        <button type="button" className={classNames} disabled={disabled} onClick={onClick}>
            {icon && <span className="context-menu__item-icon">{icon}</span>}
            <span className="context-menu__item-label">{label}</span>
        </button>
    );
}

/** 分隔线 */
function ContextMenuDivider() {
    return <div className="context-menu__divider" />;
}

// ────────────────────────────────────────────────────────────────────────────
// ContextMenu 主组件
// ────────────────────────────────────────────────────────────────────────────

export interface ContextMenuProps {
    /** 是否可见 */
    visible: boolean;
    /** 菜单位置 */
    position: ContextMenuPosition;
    /**
     * 菜单内容 — 两种模式：
     *   1. 传入 items 数组（标准模板）
     *   2. 传入 children（完全自定义）
     * 同时传入时 children 优先。
     */
    items?: ContextMenuEntry[];
    /** 完全自定义的菜单内容 */
    children?: ReactNode;
    /** 菜单关闭回调 */
    onClose?: () => void;
    /** 额外 className */
    className?: string;
}

const VIEWPORT_MARGIN = 8;

interface MenuBox {
    x: number;
    y: number;
    maxHeight: number | null;
}

/** 把菜单放进窗口。下方不够就翻到指针上方；两边都不够则占用更大的一侧并滚动。 */
function placeMenu(
    anchor: ContextMenuPosition,
    width: number,
    height: number,
    viewportWidth: number,
    viewportHeight: number,
): MenuBox {
    const margin = VIEWPORT_MARGIN;
    let x = anchor.x;
    if (x + width > viewportWidth - margin) x = viewportWidth - width - margin;
    if (x < margin) x = margin;

    const spaceBelow = viewportHeight - margin - anchor.y;
    const spaceAbove = anchor.y - margin;

    if (height <= spaceBelow) {
        return { x, y: anchor.y, maxHeight: null };
    }
    if (height <= spaceAbove) {
        return { x, y: Math.max(margin, anchor.y - height), maxHeight: null };
    }
    if (spaceAbove > spaceBelow) {
        return { x, y: margin, maxHeight: Math.max(spaceAbove, margin) };
    }
    return { x, y: anchor.y, maxHeight: Math.max(spaceBelow, margin) };
}

/**
 * ContextMenu — 模式组件
 *
 * 设计稿还原：
 *   - 180px 宽，暗色玻璃态背景（bg-popover + blur）
 *   - 圆角 8px，边框 border-default，阴影 shadow-lg
 *   - 菜单项 hover：品牌色填充 + 深色文字
 *   - 危险项 hover：danger 背景 + 红色文字
 *   - 贴边时翻到窗口内；放不下则在菜单内部滚动
 *
 * 使用方式：
 *   1. 标准模板 — 传 items 数组即可
 *   2. 自定义内容 — 传 children（可使用 ContextMenu.Item / ContextMenu.Divider）
 */
function ContextMenu({ visible, position, items, children, onClose, className }: ContextMenuProps) {
    const menuRef = useRef<HTMLDivElement>(null);
    const [box, setBox] = useState<MenuBox | null>(null);

    // ── 位置调整（贴边翻转，避免首帧闪到窗口外） ──
    useLayoutEffect(() => {
        if (!visible) return;
        const el = menuRef.current;
        if (!el) return;

        let frame = 0;

        const measure = () => {
            el.style.maxHeight = 'none';
            const width = el.offsetWidth;
            const height = el.offsetHeight;
            if (width === 0 || height === 0) {
                frame = requestAnimationFrame(measure);
                return;
            }

            const next = placeMenu(position, width, height, window.innerWidth, window.innerHeight);
            el.style.maxHeight = next.maxHeight == null ? '' : `${next.maxHeight}px`;
            setBox((current) =>
                current &&
                current.x === next.x &&
                current.y === next.y &&
                current.maxHeight === next.maxHeight
                    ? current
                    : next,
            );
        };

        measure();
        window.addEventListener('resize', measure);
        return () => {
            cancelAnimationFrame(frame);
            window.removeEventListener('resize', measure);
        };
    }, [visible, position, items, children]);

    // ── 点击外部 / 滚动 → 关闭 ──
    useEffect(() => {
        if (!visible) return;

        // 用 pointerdown 而非 mousedown，避免移动端长按抬手合成事件误触关闭
        const handleClickOutside = (e: PointerEvent) => {
            if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
                onClose?.();
            }
        };

        const handleScroll = (e: Event) => {
            if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
                return;
            }
            onClose?.();
        };

        // 使用 capture 确保在目标元素的 click 之前触发
        document.addEventListener('pointerdown', handleClickOutside, true);
        document.addEventListener('scroll', handleScroll, true);

        return () => {
            document.removeEventListener('pointerdown', handleClickOutside, true);
            document.removeEventListener('scroll', handleScroll, true);
        };
    }, [visible, onClose]);

    // ── ESC 关闭 ──
    useEffect(() => {
        if (!visible) return;

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                onClose?.();
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [visible, onClose]);

    if (!visible) return null;

    const handleItemClick = (item: ContextMenuItemDef) => {
        if (item.disabled) return;
        item.onClick?.();
        onClose?.();
    };

    const renderContent = () => {
        if (children) return children;
        if (!items?.length) return null;

        return items.map((entry, index) => {
            if ('type' in entry && entry.type === 'separator') {
                return <ContextMenuDivider key={`sep-${index}`} />;
            }

            const item = entry as ContextMenuItemDef;
            return (
                <ContextMenuItem
                    key={item.id}
                    icon={item.icon}
                    label={item.label}
                    danger={item.danger}
                    disabled={item.disabled}
                    onClick={() => handleItemClick(item)}
                />
            );
        });
    };

    const menu = (
        <div
            ref={menuRef}
            className={cn('context-menu', className)}
            style={{
                left: box?.x ?? position.x,
                top: box?.y ?? position.y,
                maxHeight: box?.maxHeight ?? undefined,
                visibility: box ? 'visible' : 'hidden',
            }}
            role="menu"
        >
            {renderContent()}
        </div>
    );

    // 挂到 body，避开主壳的 overflow 裁切。网页画不出窗口，所以只在窗口内翻转。
    return createPortal(menu, document.body);
}

// ── 复合组件导出 ──
ContextMenu.Item = ContextMenuItem;
ContextMenu.Divider = ContextMenuDivider;

export { ContextMenu, ContextMenuItem, ContextMenuDivider };
