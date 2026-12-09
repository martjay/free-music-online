import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRightLeft, Check } from 'lucide-react';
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
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';

/**
 * 换源按钮。点开后列出所有开启的播放源和最近播放的平均下载速度。
 */
export default function SourceSwitchButton({ currentHash }: { currentHash: string }) {
    const { t } = useTranslation();
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);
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
        if (!open) return;
        const close = (event: PointerEvent) => {
            if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('pointerdown', close);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('pointerdown', close);
            document.removeEventListener('keydown', onKey);
        };
    }, [open]);

    return (
        <div className="l-player-bar__source-switch" ref={rootRef}>
            <button
                className={cn('l-player-bar__ctrl-btn', open && 'is-active')}
                type="button"
                title={t('playback.switch_source')}
                aria-label={t('playback.switch_source')}
                aria-expanded={open}
                onClick={() => setOpen((value) => !value)}
            >
                <ArrowRightLeft size={14} />
            </button>
            {open && (
                <div className="l-player-bar__source-menu" role="menu">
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
                                        setOpen(false);
                                        if (!current) void trackPlayer.switchToPlugin(source.hash);
                                    }}
                                >
                                    <span className="l-player-bar__source-name">{source.name}</span>
                                    <span className="l-player-bar__source-speed">
                                        {source.speed || t('playback.switch_source_unmeasured')}
                                    </span>
                                    {current && <Check size={14} />}
                                </button>
                            );
                        })
                    )}
                </div>
            )}
        </div>
    );
}
