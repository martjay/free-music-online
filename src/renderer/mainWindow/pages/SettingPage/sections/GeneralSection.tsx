import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsCard } from '../components/SettingsCard';
import { SettingRow } from '../components/SettingRow';
import { Toggle } from '@renderer/mainWindow/components/ui/Toggle';
import { Select } from '@renderer/mainWindow/components/ui/Select';
import { CheckboxGroup } from '@renderer/mainWindow/components/ui/CheckboxGroup';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import i18n, { useLangNames } from '@infra/i18n/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import formatFileSize from '@common/formatFileSize';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import { FolderOpen } from 'lucide-react';
import { isMobileApp } from '@common/runtimePlatform';

const CACHE_LIMITS_MB = [128, 256, 512, 1024, 2048, 4096];

/**
 * 常规设置
 *
 * 配置项：checkUpdate、useGithubMirror、closeBehavior、language、maxHistoryLength、
 *         musicListHideColumns、缓存
 */
export function GeneralSection() {
    const { t } = useTranslation();
    const [checkUpdate, setCheckUpdate] = useConfigValue('normal.checkUpdate');
    const [useGithubMirror, setUseGithubMirror] = useConfigValue('normal.useGithubMirror');
    const [closeBehavior, setCloseBehavior] = useConfigValue('normal.closeBehavior');
    const [language, setLanguage] = useConfigValue('normal.language');
    const [maxHistory, setMaxHistory] = useConfigValue('normal.maxHistoryLength');
    const [columnsHidden, setColumnsHidden] = useConfigValue('normal.musicListHideColumns');

    const [cacheMaxMb, setCacheMaxMb] = useConfigValue('playMusic.cacheMaxMb');
    const [cachePath, setCachePath] = useConfigValue('playMusic.cachePath');

    const langNames = useLangNames();
    const [cacheSize, setCacheSize] = useState('--');
    const [cacheDir, setCacheDir] = useState('');
    const refreshTimers = useRef<number[]>([]);
    const mobile = isMobileApp();

    const refreshCache = useCallback(() => {
        void Promise.all([systemUtil.getCacheSize(), systemUtil.getCacheDirectory()]).then(
            ([bytes, dir]) => {
                setCacheSize(formatFileSize(bytes));
                if (dir) setCacheDir(dir);
            },
        );
    }, []);

    const scheduleCacheRefresh = useCallback(() => {
        refreshTimers.current.forEach((timer) => window.clearTimeout(timer));
        refreshTimers.current = [200, 700].map((delay) => window.setTimeout(refreshCache, delay));
    }, [refreshCache]);

    useEffect(() => {
        refreshCache();
        const timers = refreshTimers;
        return () => {
            timers.current.forEach((timer) => window.clearTimeout(timer));
        };
    }, [refreshCache]);

    const handleChangeLanguage = useCallback(
        (lang: string) => {
            setLanguage(lang);
            i18n.changeLanguage(lang);
        },
        [setLanguage],
    );

    const handleClearCache = useCallback(() => {
        systemUtil.clearCache();
        setCacheSize('0 B');
        scheduleCacheRefresh();
    }, [scheduleCacheRefresh]);

    const handleChooseCachePath = useCallback(async () => {
        const result = await systemUtil.showOpenDialog({
            properties: ['openDirectory'],
            defaultPath: cacheDir || undefined,
        });
        if (!result.canceled && result.filePaths[0]) {
            setCachePath(result.filePaths[0]);
            scheduleCacheRefresh();
        }
    }, [cacheDir, scheduleCacheRefresh, setCachePath]);

    const handleOpenCachePath = useCallback(() => {
        if (cacheDir) systemUtil.openPath(cacheDir);
    }, [cacheDir]);

    const handleResetCachePath = useCallback(() => {
        setCachePath('');
        scheduleCacheRefresh();
    }, [scheduleCacheRefresh, setCachePath]);

    const cacheLimit = cacheMaxMb ?? 512;
    const cacheLimitOptions = (
        CACHE_LIMITS_MB.includes(cacheLimit) ? CACHE_LIMITS_MB : [cacheLimit, ...CACHE_LIMITS_MB]
    ).map((mb) => ({
        value: String(mb),
        label: t('settings.general.cache_limit_mb', { count: mb }),
    }));

    const languageOptions = useMemo(
        () =>
            langNames.map((lang) => ({
                value: lang,
                label: t(`settings.language_name.${lang}`, lang),
            })),
        [langNames, t],
    );

    return (
        <SettingsCard
            title={t('settings.section_name.general')}
            subtitle={t('settings.general.subtitle')}
        >
            <SettingRow
                label={t('settings.general.check_update_label')}
                description={t('settings.general.check_update_desc')}
                control={<Toggle checked={checkUpdate ?? true} onChange={setCheckUpdate} />}
            />
            <SettingRow
                label={t('settings.general.github_mirror_label')}
                description={t('settings.general.github_mirror_desc')}
                control={<Toggle checked={useGithubMirror ?? true} onChange={setUseGithubMirror} />}
            />
            <SettingRow
                desktopOnly
                label={t('settings.general.close_behavior_label')}
                description={t('settings.general.close_behavior_desc')}
                control={
                    <Select
                        value={closeBehavior ?? 'minimize'}
                        onChange={setCloseBehavior}
                        options={[
                            { value: 'exit_app', label: t('settings.general.exit_app') },
                            { value: 'minimize', label: t('settings.general.minimize_to_tray') },
                        ]}
                    />
                }
            />
            <SettingRow
                label={t('settings.general.language_label')}
                description={t('settings.general.language_desc')}
                control={
                    <Select
                        value={language ?? 'zh-CN'}
                        onChange={handleChangeLanguage}
                        options={languageOptions}
                    />
                }
            />
            <SettingRow
                label={t('settings.general.max_history_label')}
                description={t('settings.general.max_history_desc')}
                control={
                    <Select
                        value={String(maxHistory ?? 30)}
                        onChange={(val) => setMaxHistory(Number(val))}
                        options={[
                            {
                                value: '15',
                                label: t('settings.general.history_count', { count: 15 }),
                            },
                            {
                                value: '30',
                                label: t('settings.general.history_count', { count: 30 }),
                            },
                            {
                                value: '45',
                                label: t('settings.general.history_count', { count: 45 }),
                            },
                            {
                                value: '60',
                                label: t('settings.general.history_count', { count: 60 }),
                            },
                            {
                                value: '100',
                                label: t('settings.general.history_count', { count: 100 }),
                            },
                            {
                                value: '200',
                                label: t('settings.general.history_count', { count: 200 }),
                            },
                            {
                                value: '300',
                                label: t('settings.general.history_count', { count: 300 }),
                            },
                        ]}
                    />
                }
            />
            <SettingRow
                desktopOnly
                label={t('settings.general.hide_columns_label')}
                description={t('settings.general.hide_columns_desc')}
                control={
                    <CheckboxGroup
                        value={columnsHidden ?? []}
                        options={[
                            { value: 'duration', label: t('settings.general.col_duration') },
                            { value: 'platform', label: t('settings.general.col_platform') },
                        ]}
                        onChange={setColumnsHidden}
                    />
                }
            />
            <SettingRow
                label={t('settings.general.rollback_label')}
                description={t('settings.general.rollback_desc')}
                control={
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => showModal('RollbackModal')}
                    >
                        {t('settings.general.rollback_button')}
                    </Button>
                }
            />
            <SettingRow
                label={t('settings.general.cache_limit_label')}
                description={t('settings.general.cache_limit_desc')}
                control={
                    <Select
                        value={String(cacheLimit)}
                        onChange={(val) => {
                            setCacheMaxMb(Number(val));
                            scheduleCacheRefresh();
                        }}
                        options={cacheLimitOptions}
                    />
                }
            />
            <SettingRow
                label={t('settings.general.cache_path_label')}
                description={
                    mobile
                        ? t('settings.general.cache_path_desc_mobile')
                        : t('settings.general.cache_path_desc')
                }
                control={
                    <div className="p-setting__path-picker">
                        <div className="p-setting__path-display" title={cacheDir}>
                            {cacheDir || '--'}
                        </div>
                        {mobile ? null : (
                            <Button variant="secondary" size="sm" onClick={handleChooseCachePath}>
                                {t('settings.download.change')}
                            </Button>
                        )}
                        {cachePath ? (
                            <Button variant="secondary" size="sm" onClick={handleResetCachePath}>
                                {t('settings.general.cache_use_default')}
                            </Button>
                        ) : null}
                        <Button
                            variant="icon"
                            size="sq"
                            icon={<FolderOpen width={16} height={16} />}
                            onClick={handleOpenCachePath}
                        />
                    </div>
                }
            />
            <SettingRow
                label={t('settings.general.cache_label')}
                description={t('settings.general.cache_desc')}
                control={
                    <div className="p-setting__cache-row">
                        <span className="p-setting__cache-size">{cacheSize}</span>
                        <Button variant="secondary" size="sm" onClick={handleClearCache}>
                            {t('settings.general.clear_cache')}
                        </Button>
                    </div>
                }
            />
        </SettingsCard>
    );
}
