import { createElement } from 'react';
import { Download } from 'lucide-react';
import type { ContextMenuEntry } from '../../ui/ContextMenu';
import { showModal } from '../../ui/Modal/modalManager';
import i18n from '@infra/i18n/renderer';
import { isMagicDownloadUnlocked } from '@renderer/mainWindow/core/magicDownload';
import { loadEntireAlbum } from '@renderer/mainWindow/core/collectionDownload';

export interface AlbumDownloadMenuContext {
    album: IAlbum.IAlbumItem;
}

export function AlbumDownloadMenu(ctx: AlbumDownloadMenuContext): ContextMenuEntry[] {
    if (!isMagicDownloadUnlocked()) return [];
    const album = ctx.album;
    return [
        {
            id: 'download-album',
            icon: createElement(Download),
            label: i18n.t('download.batch'),
            onClick() {
                showModal('BatchDownloadModal', {
                    folderName: album.title || '',
                    loadTracks: () => loadEntireAlbum(album),
                });
            },
        },
    ];
}
