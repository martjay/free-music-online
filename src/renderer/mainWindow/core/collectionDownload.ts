import pluginManager from '@infra/pluginManager/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import musicSheet from '@infra/musicSheet/renderer';
import i18n from '@infra/i18n/renderer';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';

const MAX_PAGES = 40;

export async function loadEntireAlbum(album: IAlbum.IAlbumItem): Promise<IMusic.IMusicItem[]> {
    const tracks: IMusic.IMusicItem[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
        const result = await pluginManager.callPluginMethod({
            platform: album.platform,
            method: 'getAlbumInfo',
            args: [album, page],
        });
        const pageTracks = result?.musicList ?? [];
        tracks.push(...pageTracks);
        if (result?.isEnd || pageTracks.length === 0) break;
    }
    return tracks;
}

export async function loadEntireSheet(sheet: IMusic.IMusicSheetItem): Promise<IMusic.IMusicItem[]> {
    const tracks: IMusic.IMusicItem[] = [];
    try {
        for (let page = 1; page <= MAX_PAGES; page += 1) {
            const result = await pluginManager.callPluginMethod({
                platform: sheet.platform,
                method: 'getMusicSheetInfo',
                args: [sheet, page],
            });
            const pageTracks = result?.musicList ?? [];
            tracks.push(...pageTracks);
            if (result?.isEnd || pageTracks.length === 0) break;
        }
    } catch {
        if (tracks.length > 0) return tracks;
    }
    if (tracks.length > 0) return tracks;
    return musicSheet.getStarredSheetMusic(sheet.platform, String(sheet.id));
}

export async function loadEntireTopList(
    sheet: IMusic.IMusicSheetItem,
): Promise<IMusic.IMusicItem[]> {
    const tracks: IMusic.IMusicItem[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
        const result = await pluginManager.callPluginMethod({
            platform: sheet.platform,
            method: 'getTopListDetail',
            args: [sheet, page],
        });
        const pageTracks = result?.musicList ?? [];
        tracks.push(...pageTracks);
        if (result?.isEnd || pageTracks.length === 0) break;
    }
    return tracks;
}

export async function loadEntireArtistMusic(
    artist: IArtist.IArtistItem,
): Promise<IMusic.IMusicItem[]> {
    const tracks: IMusic.IMusicItem[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
        const result = await pluginManager.callPluginMethod({
            platform: artist.platform,
            method: 'getArtistWorks',
            args: [artist, page, 'music'],
        });
        const pageTracks = result?.data ?? [];
        tracks.push(...pageTracks);
        if (result?.isEnd || pageTracks.length === 0) break;
    }
    return tracks;
}

export async function downloadMusicCollection(
    tracks: readonly IMusic.IMusicItem[],
    folderName: string,
    quality?: IMusic.IQualityKey,
): Promise<{ added: number; skipped: number }> {
    let added = 0;
    let skipped = 0;
    for (const musicItem of tracks) {
        try {
            await downloadManager.addTask({ musicItem, folderName, quality });
            added += 1;
        } catch {
            skipped += 1;
        }
    }
    return { added, skipped };
}

export function toastCollectionDownload(added: number, skipped: number): void {
    if (added === 0 && skipped === 0) {
        showToast(i18n.t('download.collection_empty'), { type: 'warn' });
        return;
    }
    if (added === 0) {
        showToast(i18n.t('download.collection_all_skipped', { count: skipped }), { type: 'warn' });
        return;
    }
    showToast(
        skipped > 0
            ? i18n.t('download.collection_started_skipped', { added, skipped })
            : i18n.t('download.collection_started', { count: added }),
    );
}
