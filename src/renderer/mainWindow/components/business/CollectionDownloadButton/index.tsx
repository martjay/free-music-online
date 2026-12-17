import { useTranslation } from 'react-i18next';
import { Download } from 'lucide-react';
import { Button } from '../../ui/Button';
import { showModal } from '../../ui/Modal/modalManager';
import { useMagicDownloadUnlocked } from '@renderer/mainWindow/core/magicDownload';

export function CollectionDownloadButton({
    folderName,
    tracks,
    disabled = false,
    resolveTracks,
}: {
    folderName: string;
    tracks?: readonly IMusic.IMusicItem[];
    disabled?: boolean;
    resolveTracks?: () => Promise<readonly IMusic.IMusicItem[]>;
}) {
    const { t } = useTranslation();
    const unlocked = useMagicDownloadUnlocked();
    if (!unlocked) return null;

    return (
        <Button
            variant="secondary"
            size="md"
            icon={<Download size={16} />}
            disabled={disabled || (!resolveTracks && (tracks?.length ?? 0) === 0)}
            onClick={() => {
                showModal('BatchDownloadModal', {
                    folderName,
                    tracks: resolveTracks ? undefined : tracks,
                    loadTracks: resolveTracks,
                });
            }}
        >
            {t('download.batch')}
        </Button>
    );
}
