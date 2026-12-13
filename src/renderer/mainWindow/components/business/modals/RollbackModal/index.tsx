import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { tauriInvoke, tauriListen } from '@infra/tauriBridge/ipc';
import {
    APP_ROLLBACK_TASK_ID,
    applyDownloadedRelease,
    downloadAppRelease,
    listPreviousReleases,
    type IPreviousRelease,
} from '@renderer/mainWindow/common/installRelease';
import './index.scss';

export interface RollbackModalProps {
    close: () => void;
}

type LoadState = 'loading' | 'ready' | 'empty' | 'failed';
type InstallPhase = 'idle' | 'downloading' | 'installing' | 'failed';

/**
 * 回退弹窗：列出当前版本前面的两个正式版，各自可以一键安装。
 */
export default function RollbackModal({ close }: RollbackModalProps) {
    const { t } = useTranslation();
    const currentVersion = globalContext.appVersion;
    const [loadState, setLoadState] = useState<LoadState>('loading');
    const [releases, setReleases] = useState<IPreviousRelease[]>([]);
    const [installingVersion, setInstallingVersion] = useState('');
    const [phase, setPhase] = useState<InstallPhase>('idle');
    const [percent, setPercent] = useState(0);

    const load = useCallback(async () => {
        setLoadState('loading');
        try {
            const previous = await listPreviousReleases(currentVersion);
            setReleases(previous);
            setLoadState(previous.length > 0 ? 'ready' : 'empty');
        } catch {
            setLoadState('failed');
        }
    }, [currentVersion]);

    useEffect(() => {
        void load();
    }, [load]);

    useEffect(() => {
        if (phase !== 'downloading') return;
        let unlisten = () => {};
        let disposed = false;
        tauriListen<{ taskId: string; downloadedBytes: number; totalBytes?: number | null }>(
            'tauri-download-progress',
            (payload) => {
                if (payload.taskId !== APP_ROLLBACK_TASK_ID || !payload.totalBytes) return;
                setPercent(
                    Math.min(100, Math.round((payload.downloadedBytes / payload.totalBytes) * 100)),
                );
            },
        ).then((stop) => {
            if (disposed) stop();
            else unlisten = stop;
        });
        return () => {
            disposed = true;
            unlisten();
        };
    }, [phase]);

    const handleInstall = useCallback(
        async (version: string) => {
            if (phase === 'downloading' || phase === 'installing') return;
            setInstallingVersion(version);
            setPhase('downloading');
            setPercent(0);
            try {
                const path = await downloadAppRelease(version, APP_ROLLBACK_TASK_ID);
                setPercent(100);
                setPhase('installing');
                await applyDownloadedRelease(path);
            } catch {
                setPhase('failed');
            }
        },
        [phase],
    );

    const handleClose = useCallback(() => {
        if (phase === 'installing') return;
        if (phase === 'downloading') {
            tauriInvoke('download_cancel', { taskId: APP_ROLLBACK_TASK_ID }).catch(() => {});
        }
        close();
    }, [close, phase]);

    const busy = phase === 'downloading' || phase === 'installing';

    return (
        <Modal
            open
            onClose={handleClose}
            title={t('settings.general.rollback_title')}
            size="sm"
            footer={
                <div className="rollback-modal__footer">
                    <Button variant="secondary" size="sm" onClick={handleClose} disabled={busy}>
                        {t('common.close')}
                    </Button>
                </div>
            }
        >
            <p className="rollback-modal__current">
                {t('settings.general.rollback_current', { version: currentVersion })}
            </p>
            <p className="rollback-modal__hint">{t('settings.general.rollback_hint')}</p>
            {loadState === 'loading' ? (
                <p className="rollback-modal__status">{t('settings.general.rollback_loading')}</p>
            ) : null}
            {loadState === 'empty' ? (
                <p className="rollback-modal__status">{t('settings.general.rollback_empty')}</p>
            ) : null}
            {loadState === 'failed' ? (
                <div className="rollback-modal__status">
                    <p>{t('settings.general.rollback_failed')}</p>
                    <Button variant="secondary" size="sm" onClick={() => void load()}>
                        {t('settings.general.rollback_retry')}
                    </Button>
                </div>
            ) : null}
            {loadState === 'ready' ? (
                <ul className="rollback-modal__list">
                    {releases.map((release) => (
                        <li key={release.version} className="rollback-modal__item">
                            <div className="rollback-modal__item-copy">
                                <strong>v{release.version}</strong>
                                {release.changeLog.length > 0 ? (
                                    <span>{release.changeLog.join(' · ')}</span>
                                ) : null}
                            </div>
                            <Button
                                variant="primary"
                                size="sm"
                                loading={busy && installingVersion === release.version}
                                disabled={busy}
                                onClick={() => void handleInstall(release.version)}
                            >
                                {t('settings.general.rollback_install')}
                            </Button>
                        </li>
                    ))}
                </ul>
            ) : null}
            {phase !== 'idle' ? (
                <div className="update-modal__progress" aria-live="polite">
                    <div className="update-modal__progress-track">
                        <div
                            className="update-modal__progress-bar"
                            style={{ width: phase === 'installing' ? '100%' : `${percent}%` }}
                        />
                    </div>
                    <span>
                        {phase === 'failed'
                            ? t('app.update_failed')
                            : phase === 'installing'
                              ? t('app.update_installing')
                              : t('app.update_downloading', { percent })}
                    </span>
                </div>
            ) : null}
        </Modal>
    );
}
