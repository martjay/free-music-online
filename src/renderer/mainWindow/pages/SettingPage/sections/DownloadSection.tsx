import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderOpen } from 'lucide-react';
import { SettingsCard } from '../components/SettingsCard';
import { SettingRow } from '../components/SettingRow';
import { Select } from '@renderer/mainWindow/components/ui/Select';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { Toggle } from '@renderer/mainWindow/components/ui/Toggle';
import { isMobileApp } from '@common/runtimePlatform';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import systemUtil from '@infra/systemUtil/renderer';
import {
    lockMagicDownload,
    unlockMagicDownload,
    useMagicDownloadUnlocked,
} from '@renderer/mainWindow/core/magicDownload';

const MAGIC_HOVER = '你不需要知道这是什么按钮';
const MAGIC_PASSWORD = 'free123456';
const MAGIC_CLICKS = 6;
const MAGIC_GAP_MS = 1200;

/**
 * 下载设置
 *
 * 配置项：download.path、defaultQuality、whenQualityMissing、concurrency、filenameFormat
 */
export function DownloadSection() {
    const { t } = useTranslation();
    const [downloadPath, setDownloadPath] = useConfigValue('download.path');
    const [defaultQuality, setDefaultQuality] = useConfigValue('download.defaultQuality');
    const [whenQualityMissing, setWhenQualityMissing] = useConfigValue(
        'download.whenQualityMissing',
    );
    const [concurrency, setConcurrency] = useConfigValue('download.concurrency');
    const [filenameFormat, setFilenameFormat] = useConfigValue('download.filenameFormat');
    const [rejectShortPreview, setRejectShortPreview] = useConfigValue(
        'download.rejectShortPreview',
    );
    const [shortPreviewLimitSec, setShortPreviewLimitSec] = useConfigValue(
        'download.shortPreviewLimitSec',
    );

    const mobile = isMobileApp();
    const effectiveDownloadPath = mobile
        ? window.globalContext.appPath.defaultDownloadPath
        : downloadPath || window.globalContext.appPath.defaultDownloadPath;

    const handleChoosePath = useCallback(async () => {
        const result = await systemUtil.showOpenDialog({
            properties: ['openDirectory'],
            defaultPath: effectiveDownloadPath,
        });
        if (!result.canceled && result.filePaths[0]) {
            setDownloadPath(result.filePaths[0]);
        }
    }, [effectiveDownloadPath, setDownloadPath]);

    const handleOpenPath = useCallback(() => {
        systemUtil.openPath(effectiveDownloadPath);
    }, [effectiveDownloadPath]);

    const magicUnlocked = useMagicDownloadUnlocked();
    const magicClicks = useRef(0);
    const magicLastClick = useRef(0);
    const [magicPrompt, setMagicPrompt] = useState(false);
    const [magicPassword, setMagicPassword] = useState('');
    const [magicDenied, setMagicDenied] = useState(false);

    const handleMagicClick = useCallback(() => {
        const now = Date.now();
        if (now - magicLastClick.current > MAGIC_GAP_MS) {
            magicClicks.current = 0;
        }
        magicLastClick.current = now;
        magicClicks.current += 1;
        if (magicClicks.current >= MAGIC_CLICKS) {
            magicClicks.current = 0;
            setMagicPassword('');
            setMagicDenied(false);
            setMagicPrompt(true);
        }
    }, []);

    const submitMagicPassword = useCallback(() => {
        if (magicPassword.trim() === MAGIC_PASSWORD) {
            unlockMagicDownload();
            setMagicPrompt(false);
            setMagicPassword('');
            setMagicDenied(false);
            return;
        }
        setMagicDenied(true);
    }, [magicPassword]);

    const previewLimit = shortPreviewLimitSec ?? 65;
    const previewMinutes = Math.floor(previewLimit / 60);
    const previewSeconds = previewLimit % 60;
    const commitPreviewLimit = useCallback(
        (minutes: number, seconds: number) => {
            const safeMinutes = Number.isFinite(minutes)
                ? Math.max(0, Math.min(30, Math.floor(minutes)))
                : 0;
            const safeSeconds = Number.isFinite(seconds)
                ? Math.max(0, Math.min(59, Math.floor(seconds)))
                : 0;
            setShortPreviewLimitSec(Math.max(1, safeMinutes * 60 + safeSeconds));
        },
        [setShortPreviewLimitSec],
    );

    return (
        <SettingsCard
            title={t('settings.section_name.download')}
            subtitle={t('settings.download.subtitle')}
        >
            <SettingRow
                label={t('settings.download.path_label')}
                description={
                    mobile
                        ? t('settings.download.path_desc_mobile')
                        : t('settings.download.path_desc')
                }
                control={
                    <div className="p-setting__path-picker">
                        <div className="p-setting__path-display">{effectiveDownloadPath}</div>
                        {mobile ? null : (
                            <Button variant="secondary" size="sm" onClick={handleChoosePath}>
                                {t('settings.download.change')}
                            </Button>
                        )}
                        <Button
                            variant="icon"
                            size="sq"
                            icon={<FolderOpen width={16} height={16} />}
                            onClick={handleOpenPath}
                        />
                    </div>
                }
            />
            <SettingRow
                label={t('settings.download.default_quality_label')}
                description={t('settings.download.default_quality_desc')}
                control={
                    <Select
                        value={defaultQuality ?? 'standard'}
                        onChange={setDefaultQuality}
                        options={[
                            { value: 'low', label: t('quality.low') },
                            { value: 'standard', label: t('quality.standard') },
                            { value: 'high', label: t('quality.high') },
                            { value: 'super', label: t('quality.super') },
                        ]}
                    />
                }
            />
            <SettingRow
                label={t('settings.download.when_quality_missing_label')}
                description={t('settings.download.when_quality_missing_desc')}
                control={
                    <Select
                        value={whenQualityMissing ?? 'lower'}
                        onChange={setWhenQualityMissing}
                        options={[
                            { value: 'lower', label: t('settings.download.download_lower') },
                            { value: 'higher', label: t('settings.download.download_higher') },
                        ]}
                    />
                }
            />
            <SettingRow
                label={t('settings.download.short_preview_label')}
                description={t('settings.download.short_preview_desc')}
                control={
                    <Toggle checked={rejectShortPreview ?? true} onChange={setRejectShortPreview} />
                }
            />
            <SettingRow
                label={t('settings.download.short_preview_limit_label')}
                description={t('settings.download.short_preview_limit_desc')}
                control={
                    <div className="p-setting__duration">
                        <input
                            className="p-setting__duration-input"
                            type="number"
                            min={0}
                            max={30}
                            aria-label={t('settings.download.short_preview_minutes')}
                            value={previewMinutes}
                            onChange={(event) =>
                                commitPreviewLimit(Number(event.target.value), previewSeconds)
                            }
                        />
                        <span>{t('settings.download.short_preview_minutes')}</span>
                        <input
                            className="p-setting__duration-input"
                            type="number"
                            min={0}
                            max={59}
                            aria-label={t('settings.download.short_preview_seconds')}
                            value={previewSeconds}
                            onChange={(event) =>
                                commitPreviewLimit(previewMinutes, Number(event.target.value))
                            }
                        />
                        <span>{t('settings.download.short_preview_seconds')}</span>
                    </div>
                }
            />
            <SettingRow
                label={t('settings.download.concurrency_label')}
                description={t('settings.download.concurrency_desc')}
                control={
                    <Select
                        value={String(concurrency ?? 5)}
                        onChange={(val) => setConcurrency(Number(val))}
                        options={[
                            { value: '1', label: '1' },
                            { value: '3', label: '3' },
                            { value: '5', label: '5' },
                            { value: '10', label: '10' },
                        ]}
                    />
                }
            />
            <SettingRow
                label={t('settings.download.filename_format_label')}
                description={t('settings.download.filename_format_desc')}
                control={
                    <Select
                        value={filenameFormat ?? 'title-artist'}
                        onChange={setFilenameFormat}
                        options={[
                            {
                                value: 'title-artist',
                                label: t('settings.download.format_title_artist'),
                            },
                            {
                                value: 'artist-title',
                                label: t('settings.download.format_artist_title'),
                            },
                        ]}
                    />
                }
            />
            <SettingRow
                label={t('settings.download.magic_label')}
                control={
                    <div className="p-setting__magic">
                        {magicUnlocked ? (
                            <>
                                <span className="p-setting__magic-active">
                                    {t('settings.download.magic_active')}
                                </span>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => {
                                        lockMagicDownload();
                                        setMagicPrompt(false);
                                        setMagicPassword('');
                                        setMagicDenied(false);
                                    }}
                                >
                                    {t('settings.download.magic_lock')}
                                </Button>
                            </>
                        ) : (
                            <Button
                                variant="secondary"
                                size="sm"
                                title={MAGIC_HOVER}
                                onClick={handleMagicClick}
                            >
                                {t('settings.download.magic_label')}
                            </Button>
                        )}
                        {!magicUnlocked && magicPrompt ? (
                            <input
                                className="p-setting__magic-input"
                                type="password"
                                autoFocus
                                value={magicPassword}
                                aria-invalid={magicDenied}
                                onChange={(event) => {
                                    setMagicPassword(event.target.value);
                                    setMagicDenied(false);
                                }}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                        submitMagicPassword();
                                    }
                                }}
                            />
                        ) : null}
                        {magicDenied ? (
                            <span className="p-setting__magic-denied">
                                {t('settings.download.magic_denied')}
                            </span>
                        ) : null}
                    </div>
                }
            />
        </SettingsCard>
    );
}
