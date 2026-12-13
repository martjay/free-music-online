import { compare } from 'compare-versions';
import appConfig from '@infra/appConfig/renderer';
import {
    appAndroidPackageUrl,
    appInstallerUrl,
    githubReleaseEndpoints,
    installerEndpoints,
} from '@infra/systemUtil/common/constant';
import { getRuntimePlatform } from '@common/runtimePlatform';
import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { clearPendingUpdate } from './updateNotice';

export const APP_UPDATE_TASK_ID = 'app-update';
export const APP_ROLLBACK_TASK_ID = 'app-rollback';

export interface IPreviousRelease {
    version: string;
    changeLog: string[];
}

function changelogFromBody(body: string): string[] {
    return body
        .split(/\r?\n/)
        .map((line) =>
            line
                .replace(/^[-*]\s*/, '')
                .replace(/^#+\s*/, '')
                .replace(/\*\*/g, '')
                .trim(),
        )
        .filter(
            (line) =>
                line.length > 0 &&
                !/^https?:\/\//.test(line) &&
                !/^Free Music Online v/i.test(line) &&
                line !== '本次更新' &&
                line !== '下载',
        )
        .slice(0, 4);
}

/** 当前版本之前的两个正式版，从新到旧。 */
export async function listPreviousReleases(currentVersion: string): Promise<IPreviousRelease[]> {
    const useMirror = appConfig.getConfigByKey('normal.useGithubMirror') !== false;
    const hasProxy =
        (await tauriInvoke<boolean>('system_proxy_enabled').catch(() => false)) === true;
    for (const source of githubReleaseEndpoints(useMirror, hasProxy)) {
        try {
            const res = await tauriInvoke<{ statusCode: number; body: string }>('http_request', {
                url: source.url,
                options: {
                    method: 'GET',
                    headers: {
                        Accept: 'application/vnd.github+json',
                        'User-Agent': 'FreeMusicOnline',
                    },
                    timeoutMs: 8000,
                    proxy: source.proxy,
                },
            });
            if (!res || res.statusCode !== 200 || typeof res.body !== 'string') continue;
            const payload = JSON.parse(res.body) as unknown;
            if (!Array.isArray(payload)) continue;
            const releases: IPreviousRelease[] = [];
            for (const entry of payload) {
                if (!entry || typeof entry !== 'object') continue;
                const row = entry as {
                    tag_name?: unknown;
                    body?: unknown;
                    draft?: unknown;
                    prerelease?: unknown;
                };
                if (row.draft === true || row.prerelease === true) continue;
                const tag = typeof row.tag_name === 'string' ? row.tag_name : '';
                const version = /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
                if (!version) continue;
                try {
                    if (!compare(version, currentVersion, '<')) continue;
                } catch {
                    continue;
                }
                releases.push({
                    version,
                    changeLog: changelogFromBody(typeof row.body === 'string' ? row.body : ''),
                });
            }
            releases.sort((left, right) => {
                try {
                    if (compare(left.version, right.version, '>')) return -1;
                    if (compare(left.version, right.version, '<')) return 1;
                    return 0;
                } catch {
                    return 0;
                }
            });
            return releases.slice(0, 2);
        } catch {
            continue;
        }
    }
    throw new Error('releases unavailable');
}

/** 下载指定版本的安装包。桌面是 exe，安卓是 apk。返回本地路径。 */
export async function downloadAppRelease(
    version: string,
    taskId: string,
    download?: string[],
): Promise<string> {
    const android = getRuntimePlatform() === 'android';
    const direct = (download ?? []).filter((item) =>
        android ? /\.apk($|\?)/i.test(item) : /\.exe($|\?)/i.test(item),
    );
    const useMirror = appConfig.getConfigByKey('normal.useGithubMirror') !== false;
    const hasProxy =
        (await tauriInvoke<boolean>('system_proxy_enabled').catch(() => false)) === true;
    const base = direct[0] || (android ? appAndroidPackageUrl(version) : appInstallerUrl(version));
    const candidates = installerEndpoints(base, useMirror, hasProxy);
    const path = await tauriInvoke<string>('app_update_installer_path', { version });
    if (!path) throw new Error('missing path');

    let saved = false;
    for (const candidate of candidates) {
        try {
            await tauriInvoke('download_file', {
                taskId,
                url: candidate.url,
                path,
                resume: false,
                proxy: candidate.proxy,
                connections: candidate.connections,
            });
            const valid = await tauriInvoke<boolean>('app_update_installer_valid', {
                installerPath: path,
            });
            if (!valid) continue;
            saved = true;
            break;
        } catch {
            saved = false;
        }
    }
    if (!saved) throw new Error('download failed');
    return path;
}

/** 打开系统安装界面。桌面会退出当前程序，把窗口交给安装包。 */
export async function applyDownloadedRelease(installerPath: string): Promise<void> {
    clearPendingUpdate();
    await tauriInvoke('apply_app_update', { installerPath });
}
