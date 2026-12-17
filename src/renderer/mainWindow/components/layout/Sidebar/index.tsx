// ============================================================================
// Sidebar — 侧边栏
// ============================================================================

import { useCallback, useEffect } from 'react';
import { useAtomValue } from 'jotai/react';
import { useTranslation } from 'react-i18next';
import {
    Clock,
    Flame,
    Heart,
    Radio,
    Trophy,
    HardDrive,
    Download,
    Plus,
    Blocks,
    Palette,
    Settings,
    FlaskConical,
    PictureInPicture2,
    Podcast,
    Music2,
    Import as ImportIcon,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useNavigate, useLocation } from 'react-router';
import { useDownloadTasks } from '@infra/downloadManager/renderer';
import { useLibraryEntries } from '@infra/library/renderer';
import { useMusicSheetList, useStarredSheets } from '@infra/musicSheet/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import { showModal } from '../../ui/Modal/modalManager';
import Badge from '../../ui/Badge';
import { isMobileApp } from '@common/runtimePlatform';
import { RoutePaths } from '../../../routes';
import type { RoutePath } from '../../../routes';
import { pendingUpdateAtom } from '@renderer/mainWindow/common/updateNotice';
import { checkAppUpdate } from '@renderer/bootstrap/postBootstrap';
import LocalSheetNavItem from './LocalSheetNavItem';
import './index.scss';

// 底部工具按钮: icon + route + i18n key
const FOOTER_TOOLS: { key: RoutePath; icon: LucideIcon; titleKey: string }[] = [
    { key: RoutePaths.PluginManager, icon: Blocks, titleKey: 'plugin.plugin_management' },
    { key: RoutePaths.Theme, icon: Palette, titleKey: 'theme.title' },
    { key: RoutePaths.Setting, icon: Settings, titleKey: 'settings.title' },
];

export default function Sidebar() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const location = useLocation();
    const sheets = useMusicSheetList();
    const starredSheets = useStarredSheets();
    const libraryEntries = useLibraryEntries();
    const pendingUpdate = useAtomValue(pendingUpdateAtom);
    const downloadTasks = useDownloadTasks();
    const activeDownloadCount = downloadTasks.reduce(
        (count, task) => (task.status === 'completed' ? count : count + 1),
        0,
    );
    const downloadBusy = downloadTasks.some(
        (task) => task.status === 'downloading' || task.status === 'pending',
    );

    useEffect(() => {
        checkAppUpdate();
    }, []);

    /** 当前路径的第一段，用于匹配静态导航项高亮 */
    const activeSegment = location.pathname.split('/')[1] ?? '';

    const handleCreateSheet = useCallback(() => {
        showModal('CreateSheetModal');
    }, []);

    const handleImportSheet = useCallback(() => {
        // 不传 plugin：先在弹窗内选择平台，再输入歌单链接
        showModal('PluginImportModal', { type: 'importMusicSheet' });
    }, []);

    const handleUpdateClick = useCallback(() => {
        if (!pendingUpdate) return;

        showModal('UpdateModal', { updateInfo: pendingUpdate });
    }, [pendingUpdate]);

    return (
        <aside className="l-sidebar">
            {/* ── 导航列表 ── */}
            <nav className="l-sidebar__nav" aria-label={t('app.nav_main')}>
                <div className="l-sidebar__drag" data-tauri-drag-region />
                {/* 在线 */}
                <div className="l-sidebar__group">
                    <div className="l-sidebar__online-row">
                        <div className="l-sidebar__group-title l-sidebar__group-title--inline">
                            {t('app.nav_online')}
                        </div>
                        {pendingUpdate && (
                            <button
                                className="l-sidebar__update-trigger"
                                type="button"
                                title={t('app.new_version_found', {
                                    version: pendingUpdate.version,
                                })}
                                aria-label={t('app.new_version_found', {
                                    version: pendingUpdate.version,
                                })}
                                onClick={handleUpdateClick}
                            >
                                <Badge variant="tint" colorScheme="warn">
                                    {t('app.update_badge')}
                                </Badge>
                            </button>
                        )}
                    </div>
                    <NavItem
                        route={RoutePaths.Toplist}
                        icon={Trophy}
                        text={t('toplist.title')}
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                    <NavItem
                        route={RoutePaths.RecommendSheets}
                        icon={Flame}
                        text={t('playlist.recommend')}
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                    <NavItem
                        route={RoutePaths.NeteaseRecommend}
                        icon={Radio}
                        text={t('netease.nav_title')}
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                    <NavItem
                        route={RoutePaths.QqMusic}
                        icon={Music2}
                        text={t('qq.nav_title')}
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                    <NavItem
                        route={RoutePaths.Radio}
                        icon={Podcast}
                        text={t('radio.title')}
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                </div>
                {/* 本地 */}
                <div className="l-sidebar__group">
                    <div className="l-sidebar__group-title">{t('app.nav_local')}</div>
                    <NavItem
                        route={RoutePaths.LocalMusic}
                        icon={HardDrive}
                        text={t('local_music.title')}
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                    <NavItem
                        route={RoutePaths.Download}
                        icon={Download}
                        text={t('download.title')}
                        count={activeDownloadCount}
                        busy={downloadBusy}
                        title={
                            activeDownloadCount > 0
                                ? t('download.nav_busy', { count: activeDownloadCount })
                                : undefined
                        }
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                    <NavItem
                        route={RoutePaths.RecentlyPlayed}
                        icon={Clock}
                        text={t('history.title')}
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                </div>

                {/* ── 创建的歌单 ── */}
                <div className="l-sidebar__group">
                    <div className="l-sidebar__group-header">
                        <div className="l-sidebar__group-title">{t('playlist.created_sheets')}</div>
                        <div className="l-sidebar__group-actions">
                            <button
                                className="l-sidebar__group-action"
                                type="button"
                                title={t('plugin.method_import_music_sheet')}
                                onClick={handleImportSheet}
                            >
                                <ImportIcon size={14} />
                                <span className="l-sidebar__group-action-label">
                                    {t('plugin.method_import_music_sheet')}
                                </span>
                            </button>
                            <button
                                className="l-sidebar__group-action"
                                type="button"
                                title={t('playlist.create_sheet')}
                                onClick={handleCreateSheet}
                            >
                                <Plus size={14} />
                                <span className="l-sidebar__group-action-label">
                                    {t('playlist.create_sheet')}
                                </span>
                            </button>
                        </div>
                    </div>
                    {sheets.length > 0 ? (
                        sheets.map((sheet) => (
                            <LocalSheetNavItem
                                key={sheet.id}
                                sheet={sheet}
                                pathname={location.pathname}
                                navigate={navigate}
                            />
                        ))
                    ) : (
                        <div className="l-sidebar__placeholder">{t('playlist.no_sheets')}</div>
                    )}
                </div>

                <div className="l-sidebar__group">
                    <div className="l-sidebar__group-title">{t('playlist.library')}</div>
                    <NavItem
                        route={RoutePaths.Library}
                        icon={Heart}
                        text={t('playlist.library_open')}
                        count={starredSheets.length + libraryEntries.length}
                        activeSegment={activeSegment}
                        navigate={navigate}
                    />
                </div>
            </nav>

            {/* ── 底部工具栏 ── */}
            <div className="l-sidebar__footer">
                {FOOTER_TOOLS.map((tool) => (
                    <button
                        key={tool.key}
                        className={`l-sidebar__tool-btn${
                            activeSegment === tool.key ? ' is-active' : ''
                        }`}
                        type="button"
                        title={t(tool.titleKey)}
                        onClick={() => navigate(`/${tool.key}`)}
                    >
                        <tool.icon size={16} />
                        {isMobileApp() ? <span>{t(tool.titleKey)}</span> : null}
                    </button>
                ))}

                <button
                    className="l-sidebar__tool-btn l-sidebar__tool-btn--minimode"
                    type="button"
                    title={t('app.minimode')}
                    onClick={() => systemUtil.enterMinimode()}
                >
                    <PictureInPicture2 size={16} />
                </button>

                {/* 开发模式：组件展示入口 */}
                {__DEV__ && (
                    <button
                        className={`l-sidebar__tool-btn l-sidebar__tool-btn--dev${
                            activeSegment === RoutePaths.ComponentShowcase.split('/')[0]
                                ? ' is-active'
                                : ''
                        }`}
                        type="button"
                        title={t('app.component_showcase')}
                        onClick={() => navigate(`/${RoutePaths.ComponentShowcase}`)}
                    >
                        <FlaskConical size={16} />
                    </button>
                )}
            </div>
        </aside>
    );
}

/** Inline nav item — avoids map overhead for static items */
function NavItem({
    route,
    icon: Icon,
    text,
    count,
    busy = false,
    title,
    activeSegment,
    navigate,
}: {
    route: RoutePath;
    icon: LucideIcon;
    text: string;
    count?: number;
    busy?: boolean;
    title?: string;
    activeSegment: string;
    navigate: (to: string) => void;
}) {
    const className = [
        'l-sidebar__nav-item',
        activeSegment === route ? 'is-active' : '',
        busy ? 'is-busy' : '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <button
            className={className}
            type="button"
            title={title}
            onClick={() => navigate(`/${route}`)}
        >
            <Icon size={16} className="l-sidebar__nav-icon" />
            <span className="l-sidebar__nav-label">{text}</span>
            {count != null && count > 0 ? (
                <span className="l-sidebar__nav-count">{count}</span>
            ) : null}
        </button>
    );
}
