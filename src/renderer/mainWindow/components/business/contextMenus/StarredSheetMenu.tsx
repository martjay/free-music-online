import type { ContextMenuEntry } from '../../ui/ContextMenu';
import { showModal } from '../../ui/Modal/modalManager';
import musicSheet from '@infra/musicSheet/renderer';
import i18n from '@infra/i18n/renderer';
import { Download, Trash2 } from 'lucide-react';
import { isMagicDownloadUnlocked } from '@renderer/mainWindow/core/magicDownload';
import { loadEntireSheet } from '@renderer/mainWindow/core/collectionDownload';

export interface StarredSheetMenuContext {
    sheetItem: IMusic.IMusicSheetItem;
}

/**
 * StarredSheetMenu — 收藏歌单右键菜单模板
 *
 * 在 Sidebar 的收藏歌单列表上右键触发，提供取消收藏操作。
 */
export function StarredSheetMenu(ctx: StarredSheetMenuContext): ContextMenuEntry[] {
    const { sheetItem } = ctx;
    const entries: ContextMenuEntry[] = [];

    if (isMagicDownloadUnlocked()) {
        entries.push({
            id: 'batch-download',
            icon: <Download />,
            label: i18n.t('download.batch'),
            onClick() {
                showModal('BatchDownloadModal', {
                    folderName: sheetItem.title || '',
                    loadTracks: () => loadEntireSheet(sheetItem),
                });
            },
        });
    }

    entries.push({
        id: 'unstar',
        icon: <Trash2 />,
        label: i18n.t('playlist.unstar'),
        danger: true,
        onClick() {
            musicSheet.unstarMusicSheet(sheetItem);
        },
    });
    return entries;
}
