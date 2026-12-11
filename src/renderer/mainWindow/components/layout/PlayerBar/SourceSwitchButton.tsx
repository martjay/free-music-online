import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, Check, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@common/cn';
import {
    formatPlaybackThroughput,
    getPluginPlaybackThroughput,
} from '@infra/pluginManager/common/playbackLatency';
import { pluginPlatformLabel } from '@infra/pluginManager/common/pluginIdentity';
import {
    usePlaybackThroughputRevision,
    usePluginMeta,
    usePlugins,
} from '@infra/pluginManager/renderer/hooks';
import { PlayerState } from '@common/constant';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { usePlayerState } from '@renderer/mainWindow/core/trackPlayer/hooks';

/**
 * 换源按钮。点开后列出所有开启的播放源和最近播放的平均下载速度。
 */
export default function SourceSwitchButton({ currentHash }: { currentHash: string }) {
    const { t } = useTranslation();
    const switching = usePlayerState() === PlayerState.Buffering;
    const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const plugins = usePlugins();
    const meta = usePluginMeta();
    const speedRevision = usePlaybackThroughputRevision();

    const sources = useMemo(() => {
        return plugins
            .filter(
                (plugin) =>
                    plugin.supportedMethod.includes('getMediaSource') &&
                    meta[plugin.hash]?.enabled !== false &&
                    meta[plugin.hash]?.playbackEnabled !== false,
            )
            .map((plugin) => {
                const speed = getPluginPlaybackThroughput(plugin.hash);
                const labels = plugins.filter(
                    (item) => pluginPlatformLabel(item) === pluginPlatformLabel(plugin),
                ).length;
                const name = labels > 1 ? plugin.platform : pluginPlatformLabel(plugin);
                return {
                    hash: plugin.hash,
                    name,
                    speed: speed ? formatPlaybackThroughput(speed.bytesPerSec) : '',
                    bytesPerSec: speed?.bytesPerSec ?? -1,
                };
            })
            .sort((left, right) => right.bytesPerSec - left.bytesPerSec);
    }, [meta, plugins, speedRevision]);

    useEffect(() => {
        if (!menuPos) return;
        const close = (event: PointerEvent) => {
            const target = event.target as Node;
            if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
            setMenuPos(null);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setMenuPos(null);
        };
        const closeOnResize = () => setMenuPos(null);
        const dismiss = (event: Event) => {
            const target = event.target;
            if (target instanceof Node && menuRef.current?.contains(target)) return;
            setMenuPos(null);
        };
        const onWheel = (event: WheelEvent) => {
            const menu = menuRef.current;
            if (!menu || !menu.contains(event.target as Node)) return;
            if (menu.scrollHeight <= menu.clientHeight) return;
            event.preventDefault();
            event.stopPropagation();
            const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
            menu.scrollTop += delta;
        };
        document.addEventListener('pointerdown', close);
        document.addEventListener('keydown', onKey);
        document.addEventListener('wheel', onWheel, { capture: true, passive: false });
        window.addEventListener('scroll', dismiss, true);
        window.addEventListener('resize', closeOnResize);
        return () => {
            document.removeEventListener('pointerdown', close);
            document.removeEventListener('keydown', onKey);
            document.removeEventListener('wheel', onWheel, true);
            window.removeEventListener('scroll', dismiss, true);
            window.removeEventListener('resize', closeOnResize);
        };
    }, [menuPos]);

    const openMenu = () => {
        if (menuPos) {
            setMenuPos(null);
            return;
        }
        const rect = buttonRef.current?.getBoundingClientRect();
        if (!rect) return;
        const width = 240;
        setMenuPos({
            top: rect.top - 8,
            left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        });
    };

    return (
        <div className="l-player-bar__source-switch">
            <button
                ref={buttonRef}
                className={cn('l-player-bar__ctrl-btn', (menuPos || switching) && 'is-active')}
                type="button"
                title={t('playback.switch_source')}
                aria-label={t('playback.switch_source')}
                aria-expanded={menuPos != null}
                aria-haspopup="menu"
                onClick={openMenu}
            >
                {switching ? (
                    <Loader2 size={14} className="l-player-bar__spin" />
                ) : (
                    <ArrowRightLeft size={14} />
                )}
            </button>
            {menuPos &&
                createPortal(
                    <div
                        ref={menuRef}
                        className="l-player-bar__source-menu"
                        role="menu"
                        style={{ top: menuPos.top, left: menuPos.left }}
                    >
                        {sources.length === 0 ? (
                            <div className="l-player-bar__source-empty">
                                {t('playback.switch_source_failed')}
                            </div>
                        ) : (
                            sources.map((source) => {
                                const current = source.hash === currentHash;
                                return (
                                    <button
                                        key={source.hash}
                                        type="button"
                                        role="menuitemradio"
                                        aria-checked={current}
                                        className={cn(
                                            'l-player-bar__source-option',
                                            current && 'is-current',
                                        )}
                                        onClick={() => {
                                            setMenuPos(null);
                                            if (!current)
                                                void trackPlayer.switchToPlugin(source.hash);
                                        }}
                                    >
                                        <span className="l-player-bar__source-name">
                                            {source.name}
                                        </span>
                                        <span className="l-player-bar__source-speed">
                                            {source.speed || t('playback.switch_source_unmeasured')}
                                        </span>
                                        {current && <Check size={14} />}
                                    </button>
                                );
                            })
                        )}
                    </div>,
                    document.body,
                )}
        </div>
    );
}
