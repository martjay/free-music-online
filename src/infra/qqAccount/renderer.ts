import { useState, useEffect, useCallback, useRef } from 'react';
import { CONTEXT_BRIDGE_KEY } from './common/constant';
import type {
    IQqAccountBridge,
    IQqAccountStatus,
    IQqPlaylistPage,
    IQqPlaylistSongs,
    IQqPlaylistsParams,
    IQqPlaylistSongsParams,
} from '@appTypes/infra/qqAccount';

// Tauri bridge 在入口模块加载时同步注入
const mod = (typeof window !== 'undefined'
    ? (window as any)[CONTEXT_BRIDGE_KEY]
    : undefined) as unknown as IQqAccountBridge | undefined;

const DISCONNECTED: IQqAccountStatus = { connected: false, profile: null };

class QqAccountRenderer {
    public async getStatus(force?: boolean): Promise<IQqAccountStatus> {
        if (!mod) return DISCONNECTED;
        return mod.getStatus(force);
    }

    public async openLogin(): Promise<'connected' | 'cancelled'> {
        if (!mod) return 'cancelled';
        return mod.openLogin();
    }

    public async logout(): Promise<boolean> {
        if (!mod) return false;
        return mod.logout();
    }

    public async getRecommendations(
        expectedUserId: string,
        offset = 0,
    ): Promise<IMusic.IMusicItem[]> {
        if (!mod) return [];
        return mod.getRecommendations(expectedUserId, offset);
    }

    public async getPlaylists(params: IQqPlaylistsParams): Promise<IQqPlaylistPage> {
        if (!mod) return { items: [], nextOffset: null };
        return mod.getPlaylists(params);
    }

    public async getPlaylistSongs(params: IQqPlaylistSongsParams): Promise<IQqPlaylistSongs> {
        if (!mod) return { songs: [], nextOffset: null };
        return mod.getPlaylistSongs(params);
    }

    public onStatusChanged(callback: (status: IQqAccountStatus) => void): () => void {
        if (!mod) return () => {};
        return mod.onStatusChanged(callback);
    }
}

const qqAccount = new QqAccountRenderer();
export default qqAccount;

/**
 * React Hook: 监听 QQ 音乐账号状态。
 * refresh 会在需要时重新读取 Rust 侧 Cookie 会话，并更新本 Hook 的状态。
 */
export function useQqAccountStatus() {
    const [status, setStatus] = useState<IQqAccountStatus>(DISCONNECTED);
    const [ready, setReady] = useState(false);
    const requestId = useRef(0);
    const statusRef = useRef(status);
    statusRef.current = status;

    const refresh = useCallback(async (force = true) => {
        const id = ++requestId.current;
        // 进入页面时 Cookie 管理器可能还没就绪，第一次会读成未登录。
        // 自动刷新再读一次；手动刷新只读一轮。
        const attempts = force ? 1 : 2;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            if (attempt > 0) {
                await new Promise((resolve) => setTimeout(resolve, 400));
                if (id !== requestId.current) return statusRef.current;
            }
            try {
                const next = await qqAccount.getStatus(force);
                if (id !== requestId.current) return statusRef.current;
                if (next.connected || attempt === attempts - 1) {
                    setStatus(next);
                    setReady(true);
                    return next;
                }
            } catch {
                if (id !== requestId.current) return statusRef.current;
                if (attempt === attempts - 1) {
                    setReady(true);
                    return statusRef.current;
                }
            }
        }
        return statusRef.current;
    }, []);

    useEffect(() => {
        const unsub = qqAccount.onStatusChanged((newStatus) => {
            requestId.current++;
            setStatus(newStatus);
            setReady(true);
        });
        void refresh(false);

        return () => {
            requestId.current++;
            unsub();
        };
    }, [refresh]);

    return { status, refresh, ready };
}
