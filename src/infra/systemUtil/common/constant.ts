// ─── Update Sources ───

/** 本仓库。更新检查和安装包都从这里取，不跟随原项目发版。 */
export const APP_UPDATE_REPO = 'martjay/free-music-online';

export const APP_RELEASES_URL = `https://github.com/${APP_UPDATE_REPO}/releases/latest`;

const VERSION_JSON_URL = `https://raw.githubusercontent.com/${APP_UPDATE_REPO}/main/release/version.json`;

const JSDELIVR_VERSION_URL = `https://cdn.jsdelivr.net/gh/${APP_UPDATE_REPO}@main/release/version.json`;

/**
 * 2026-12-11 本机实测（version.json + v1.0.80 安装包分段）：
 * ghfast.top 版本约 0.9s、安装包约 1.1MB/s 且两次一致；
 * cdn.gh-proxy.org 约为它的一半；直连 GitHub 的版本文件超时。
 */
const GITHUB_MIRRORS = ['https://ghfast.top/', 'https://cdn.gh-proxy.org/'] as const;

/** 版本检查源。开启镜像时镜像在前，关闭时直连在前，后面都保留备用。 */
export function updateSources(useMirror: boolean): string[] {
    const mirrored = GITHUB_MIRRORS.map((prefix) => `${prefix}${VERSION_JSON_URL}`);
    return useMirror
        ? [mirrored[0], JSDELIVR_VERSION_URL, mirrored[1], VERSION_JSON_URL]
        : [VERSION_JSON_URL, JSDELIVR_VERSION_URL, ...mirrored];
}

/** Tauri NSIS 安装包文件名，和打包产物保持一致。 */
export function appInstallerName(version: string): string {
    return `FreeMusicOnline_${version}_x64-setup.exe`;
}

export function appInstallerUrl(version: string): string {
    return `https://github.com/${APP_UPDATE_REPO}/releases/download/v${version}/${appInstallerName(version)}`;
}

/** 安装包地址。开启镜像时镜像在前，关闭时直连在前。非 GitHub 地址只保留原链接。 */
export function withDownloadMirrors(url: string, useMirror = true): string[] {
    if (!url.includes('github.com/')) return [url];
    const mirrored = GITHUB_MIRRORS.map((prefix) => `${prefix}${url}`);
    return useMirror ? [...mirrored, url] : [url, ...mirrored];
}

/** 桥接 key */
export const CONTEXT_BRIDGE_KEY = '@infra/system-util';
