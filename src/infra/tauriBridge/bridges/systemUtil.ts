/**
 * Tauri 桥接：systemUtil
 */
import { compare } from 'compare-versions';
import { CONTEXT_BRIDGE_KEY, versionEndpoints } from '@infra/systemUtil/common/constant';
import type { IUpdateInfo } from '@appTypes/infra/systemUtil';
import { tauriInvoke } from '../ipc';

const UPDATE_CHECK_TIMEOUT_MS = 8000;

interface RemoteVersionJson {
    version: string;
    changeLog?: string[];
    download?: string[];
}

/** 读一个版本源。proxy 为 system 时走当前系统代理，direct 时不走 HTTP 代理。 */
async function fetchRemoteVersion(
    url: string,
    proxy: 'system' | 'direct',
): Promise<RemoteVersionJson | null> {
    try {
        const res = await tauriInvoke<{ statusCode: number; body: string }>('http_request', {
            url,
            options: {
                method: 'GET',
                headers: { 'Cache-Control': 'no-cache' },
                timeoutMs: UPDATE_CHECK_TIMEOUT_MS,
                proxy,
            },
        });
        if (!res || res.statusCode !== 200 || typeof res.body !== 'string') return null;
        const remote = JSON.parse(res.body) as {
            version?: unknown;
            changeLog?: unknown;
            download?: unknown;
        };
        if (!remote?.version) return null;
        return {
            version: String(remote.version),
            changeLog: Array.isArray(remote.changeLog) ? (remote.changeLog as string[]) : undefined,
            download: Array.isArray(remote.download) ? (remote.download as string[]) : undefined,
        };
    } catch {
        return null;
    }
}

async function hasSystemProxy(): Promise<boolean> {
    try {
        return (await tauriInvoke<boolean>('system_proxy_enabled')) === true;
    } catch {
        return false;
    }
}

/**
 * 检查应用更新。
 * 系统代理开着时先问 GitHub 官方地址。代理不通才换镜像。
 * 单个源超过 8 秒，或返回比当前更旧的缓存，就换下一个源。
 */
async function checkUpdateImpl(): Promise<IUpdateInfo> {
    const currentVersion = ((globalThis as any).globalContext?.appVersion as string) || '0.0.0';
    const info: IUpdateInfo = { version: currentVersion };

    // 不能在桥接模块顶层引入 appConfig。桥接要先挂到 window，配置模块才会读到它。
    const { default: appConfig } = await import('@infra/appConfig/renderer');
    const useMirror = appConfig.getConfigByKey('normal.useGithubMirror') !== false;
    const hasProxy = await hasSystemProxy();

    let sawCurrent = false;
    for (const source of versionEndpoints(useMirror, hasProxy)) {
        const remote = await fetchRemoteVersion(source.url, source.proxy);
        if (!remote) continue;
        try {
            if (compare(remote.version, currentVersion, '<')) continue;
            if (compare(remote.version, currentVersion, '>')) {
                info.update = {
                    version: remote.version,
                    changeLog: remote.changeLog,
                    download: remote.download,
                };
                return info;
            }
        } catch {
            continue;
        }
        sawCurrent = true;
    }
    if (sawCurrent) return info;

    return info;
}

export function registerSystemUtilBridge(): void {
    const mod = {
        app: {
            exitApp: () => {
                tauriInvoke('exit_app').catch(console.error);
            },
            getCacheSize: async (): Promise<number> => {
                try {
                    return (await tauriInvoke<number>('get_cache_size')) ?? 0;
                } catch {
                    return 0;
                }
            },
            getCacheDirectory: async (): Promise<string> => {
                try {
                    return (await tauriInvoke<string>('get_cache_directory')) ?? '';
                } catch {
                    return '';
                }
            },
            clearCache: () => {
                tauriInvoke('clear_cache').catch(console.error);
            },
            checkUpdate: checkUpdateImpl,
        },
        window: {
            minimizeWindow: (skipTaskBar?: boolean) => {
                tauriInvoke('minimize_window', { skipTaskBar }).catch(console.error);
            },
            showMainWindow: () => {
                tauriInvoke('show_main_window').catch(console.error);
            },
            toggleMaximize: () => {
                tauriInvoke('toggle_maximize').catch(console.error);
            },
            toggleVisible: () => {
                tauriInvoke('toggle_visible').catch(console.error);
            },
            ignoreMouseEvent: (ignore: boolean) => {
                tauriInvoke('ignore_mouse_event', { ignore }).catch(console.error);
            },
            enterMinimode: () => {
                tauriInvoke('enter_minimode').catch(console.error);
            },
            exitMinimode: () => {
                tauriInvoke('exit_minimode').catch(console.error);
            },
            toggleMinimode: () => {
                tauriInvoke('toggle_minimode').catch(console.error);
            },
            syncLyricWindow: (options: {
                enabled: boolean;
                alwaysOnTop: boolean;
                locked: boolean;
            }) => {
                tauriInvoke('sync_lyric_window', {
                    enabled: options.enabled,
                    alwaysOnTop: options.alwaysOnTop,
                    locked: options.locked,
                }).catch(console.error);
            },
        },
        shell: {
            openExternal: (url: string) => {
                tauriInvoke('open_external', { url }).catch(console.error);
            },
            openPath: (path: string) => {
                tauriInvoke('open_path', { path }).catch(console.error);
            },
            showItemInFolder: async (path: string): Promise<boolean> => {
                try {
                    return await tauriInvoke<boolean>('show_item_in_folder', { path });
                } catch {
                    return false;
                }
            },
        },
        dialog: {
            showOpenDialog: async (options: any): Promise<any> => {
                try {
                    const result = await tauriInvoke<string[] | string | null>('show_open_dialog', {
                        options,
                    });
                    if (!result) return { canceled: true, filePaths: [] };
                    return {
                        canceled: false,
                        filePaths: Array.isArray(result) ? result : [result],
                    };
                } catch {
                    return { canceled: true, filePaths: [] };
                }
            },
            showSaveDialog: async (options: any): Promise<any> => {
                try {
                    const filePath = await tauriInvoke<string | null>('show_save_dialog', {
                        options,
                    });
                    if (!filePath) return { canceled: true, filePath: undefined };
                    return { canceled: false, filePath };
                } catch {
                    return { canceled: true, filePath: undefined };
                }
            },
        },
    };

    (window as any)[CONTEXT_BRIDGE_KEY] = mod;
}
