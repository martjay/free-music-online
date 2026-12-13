import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsCard } from '../components/SettingsCard';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { A } from '@renderer/mainWindow/components/ui/A';
import { OFFICIAL_SITE_URL } from '@common/constant';
import systemUtil from '@infra/systemUtil/renderer';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import { setPendingUpdate } from '@renderer/mainWindow/common/updateNotice';
import { Github, type LucideIcon } from 'lucide-react';

const GITHUB_REPO = 'https://github.com/martjay/free-music-online';
const GITHUB_MAINTAINER = 'https://github.com/martjay';
const GITHUB_ISSUES = 'https://github.com/martjay/free-music-online/issues';
const ORIGINAL_AUTHOR_URL = 'https://github.com/raclen';
const ORIGINAL_PROJECT_URL = 'https://github.com/raclen/AnhePlayer';
const ORIGINAL_DESKTOP_URL = 'https://github.com/raclen/AnhePlayer-Desktop';
const LICENSE_URL = `${GITHUB_REPO}/blob/main/LICENSE`;

const SOCIAL_LINKS_DATA: {
    icon: LucideIcon;
    label: string;
    handle: string;
    url: string;
}[] = [{ icon: Github, label: 'GitHub', handle: '@martjay', url: GITHUB_MAINTAINER }];

export function AboutSection() {
    const { t } = useTranslation();
    const [updateStatus, setUpdateStatus] = useState<string>('');
    const [checking, setChecking] = useState(false);

    const handleCheckUpdate = useCallback(async () => {
        setChecking(true);
        setUpdateStatus('');
        try {
            const info = await systemUtil.checkUpdate();
            if (info.update) {
                setPendingUpdate(info.update);
                showModal('UpdateModal', { updateInfo: info.update });
            } else {
                setUpdateStatus(t('settings.about.already_latest_v2'));
            }
        } catch {
            setUpdateStatus(t('settings.about.check_update_failed'));
        } finally {
            setChecking(false);
        }
    }, []);

    return (
        <>
            {/* 关于 */}
            <SettingsCard
                title={t('settings.about.title')}
                subtitle={t('settings.about.subtitle')}
                action={
                    <div className="p-setting__action-row">
                        {updateStatus && (
                            <span className="p-setting__action-hint">{updateStatus}</span>
                        )}
                        <Button
                            variant="secondary"
                            size="sm"
                            loading={checking}
                            onClick={handleCheckUpdate}
                        >
                            {t('settings.about.check_update_btn')}
                        </Button>
                    </div>
                }
            >
                <div className="p-setting__about-grid">
                    <InfoRow
                        label={t('settings.about.current_version_label')}
                        value={`v${globalContext.appVersion}`}
                    />
                    <LinkRow
                        label={t('settings.about.official_site_link')}
                        text="free-music-online"
                        url={OFFICIAL_SITE_URL}
                    />
                    <LinkRow label="License" text="AGPL-3.0" url={LICENSE_URL} />
                    <LinkRow
                        label={t('settings.about.issues_link')}
                        text="GitHub Issues"
                        url={GITHUB_ISSUES}
                    />
                    <LinkRow
                        label={t('settings.about.original_author_label')}
                        text="raclen"
                        url={ORIGINAL_AUTHOR_URL}
                    />
                    <LinkRow
                        label={t('settings.about.this_repo_label')}
                        text="Free Music Online"
                        url={GITHUB_REPO}
                    />
                    <LinkRow
                        label={t('settings.about.original_project_label')}
                        text="AnhePlayer"
                        url={ORIGINAL_PROJECT_URL}
                    />
                    <LinkRow
                        label={t('settings.about.desktop_project_label')}
                        text="AnhePlayer Desktop"
                        url={ORIGINAL_DESKTOP_URL}
                    />
                    <LinkRow
                        label={t('settings.about.maintainer_label')}
                        text="martjay"
                        url={GITHUB_MAINTAINER}
                    />
                </div>
            </SettingsCard>

            <SettingsCard
                title={t('settings.about.maintainer_title')}
                subtitle={t('settings.about.maintainer_subtitle')}
            >
                <div className="p-setting__about-contact-body">
                    <div className="p-setting__about-social-list">
                        {SOCIAL_LINKS_DATA.map((item) => (
                            <SocialChip key={item.label} {...item} />
                        ))}
                    </div>
                </div>
            </SettingsCard>
        </>
    );
}

function SocialChip({
    icon: Icon,
    label,
    handle,
    url,
}: {
    icon: LucideIcon;
    label: string;
    handle: string;
    url: string;
}) {
    return (
        <A href={url} className="p-setting__about-social-chip">
            <Icon size={16} className="p-setting__about-social-chip-icon" />
            <span className="p-setting__about-social-chip-label">{label}</span>
            <span className="p-setting__about-social-chip-handle">{handle}</span>
        </A>
    );
}

function InfoRow({ label, value }: { label: string; value: string }) {
    return (
        <div className="p-setting__info-row">
            <span className="p-setting__info-label">{label}</span>
            <span className="p-setting__info-value">{value}</span>
        </div>
    );
}

function LinkRow({ label, text, url }: { label: string; text: string; url: string }) {
    return (
        <div className="p-setting__info-row">
            <span className="p-setting__info-label">{label}</span>
            <A href={url}>{text}</A>
        </div>
    );
}
