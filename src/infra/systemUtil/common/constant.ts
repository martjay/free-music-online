// ─── Update Sources ───

/** 本仓库。更新检查和安装包都从这里取，不跟随原项目发版。 */
export const APP_UPDATE_REPO = 'martjay/free-music-online';

export const APP_RELEASES_URL = `https://github.com/${APP_UPDATE_REPO}/releases/latest`;

const VERSION_JSON_URL = `https://raw.githubusercontent.com/${APP_UPDATE_REPO}/main/release/version.json`;

const RELEASES_API_URL = `https://api.github.com/repos/${APP_UPDATE_REPO}/releases?per_page=20`;

const JSDELIVR_VERSION_URL = `https://cdn.jsdelivr.net/gh/${APP_UPDATE_REPO}@main/release/version.json`;

/**
 * 镜像只在官方地址失败时使用。顺序按系统代理下的单连接速度：
 * gh-proxy.org、gh-proxy.com、cdn.gh-proxy.org。
 * 这三个镜像的单段下载可用，同时开多段会返回空内容，所以安装包多连接只用于 GitHub 官方地址。
 */
const GITHUB_MIRRORS = [
    'https://gh-proxy.org/',
    'https://gh-proxy.com/',
    'https://cdn.gh-proxy.org/',
] as const;

export interface UpdateEndpoint {
    url: string;
    proxy: 'system' | 'direct';
}

/** 开着系统代理时先问 GitHub。代理不通，或没开代理且开启了镜像，才用镜像。 */
export function versionEndpoints(useMirror: boolean, hasSystemProxy: boolean): UpdateEndpoint[] {
    const mirrors = [
        ...GITHUB_MIRRORS.map((prefix) => `${prefix}${VERSION_JSON_URL}`),
        JSDELIVR_VERSION_URL,
    ];
    if (hasSystemProxy) {
        const endpoints: UpdateEndpoint[] = [{ url: VERSION_JSON_URL, proxy: 'system' }];
        if (useMirror) {
            endpoints.push(...mirrors.map((url) => ({ url, proxy: 'system' as const })));
            endpoints.push(...mirrors.map((url) => ({ url, proxy: 'direct' as const })));
        }
        return endpoints;
    }
    if (useMirror) {
        return [
            ...mirrors.map((url) => ({ url, proxy: 'direct' as const })),
            { url: VERSION_JSON_URL, proxy: 'direct' },
        ];
    }
    return [
        { url: VERSION_JSON_URL, proxy: 'direct' },
        ...mirrors.map((url) => ({ url, proxy: 'direct' as const })),
    ];
}

/** 发布列表。用来找到当前版本前面的正式版。 */
export function githubReleaseEndpoints(
    useMirror: boolean,
    hasSystemProxy: boolean,
): UpdateEndpoint[] {
    const mirrors = GITHUB_MIRRORS.map((prefix) => `${prefix}${RELEASES_API_URL}`);
    if (hasSystemProxy) {
        const endpoints: UpdateEndpoint[] = [{ url: RELEASES_API_URL, proxy: 'system' }];
        if (useMirror) {
            endpoints.push(...mirrors.map((url) => ({ url, proxy: 'system' as const })));
            endpoints.push(...mirrors.map((url) => ({ url, proxy: 'direct' as const })));
        }
        return endpoints;
    }
    if (useMirror) {
        return [
            ...mirrors.map((url) => ({ url, proxy: 'direct' as const })),
            { url: RELEASES_API_URL, proxy: 'direct' },
        ];
    }
    return [
        { url: RELEASES_API_URL, proxy: 'direct' },
        ...mirrors.map((url) => ({ url, proxy: 'direct' as const })),
    ];
}

/** Tauri NSIS 安装包文件名，和打包产物保持一致。 */
export function appInstallerName(version: string): string {
    return `FreeMusicOnline_${version}_x64-setup.exe`;
}

export function appInstallerUrl(version: string): string {
    return `https://github.com/${APP_UPDATE_REPO}/releases/download/v${version}/${appInstallerName(version)}`;
}

/** 安卓安装包文件名，和 CI 收集到的 APK 一致。 */
export function appAndroidPackageName(version: string): string {
    return `FreeMusicOnline_${version}.apk`;
}

export function appAndroidPackageUrl(version: string): string {
    return `https://github.com/${APP_UPDATE_REPO}/releases/download/v${version}/${appAndroidPackageName(version)}`;
}

export interface InstallerEndpoint {
    url: string;
    proxy: 'system' | 'direct';
    /** GitHub 官方地址用多连接。镜像同时分段会拿到空内容，保持单连接。 */
    connections: number;
}

/** 开着系统代理时先下 GitHub 官方安装包。失败后再试镜像。 */
export function installerEndpoints(
    url: string,
    useMirror: boolean,
    hasSystemProxy: boolean,
): InstallerEndpoint[] {
    if (!url.includes('github.com/')) {
        return [{ url, proxy: 'direct', connections: 1 }];
    }
    const mirrors = GITHUB_MIRRORS.map((prefix) => `${prefix}${url}`);
    const official = (proxy: 'system' | 'direct'): InstallerEndpoint => ({
        url,
        proxy,
        connections: 4,
    });
    const mirrored = (proxy: 'system' | 'direct'): InstallerEndpoint[] =>
        mirrors.map((mirror) => ({ url: mirror, proxy, connections: 1 }));
    if (hasSystemProxy) {
        return useMirror
            ? [official('system'), ...mirrored('system'), ...mirrored('direct')]
            : [official('system')];
    }
    return useMirror
        ? [...mirrored('direct'), official('direct')]
        : [official('direct'), ...mirrored('direct')];
}

/** 桥接 key */
export const CONTEXT_BRIDGE_KEY = '@infra/system-util';
