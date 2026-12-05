/**
 * requestForwarder — Renderer 层
 *
 * 提供类型安全的代理 URL 构建工具。
 * 初始化时从 Rust bridge 获取端口并缓存，之后 buildProxyUrl() 为纯同步计算。
 * 监听端口变更事件，worker 重启后自动更新。
 */

import { CONTEXT_BRIDGE_KEY } from './common/constant';

interface IMod {
    getPort(): Promise<number | null>;
    getLocalToken?: () => Promise<string | null>;
    onPortChanged(callback: (port: number | null) => void): () => void;
}

function getMod(): IMod | undefined {
    return (window as any)[CONTEXT_BRIDGE_KEY as any] as unknown as IMod | undefined;
}

class RequestForwarder {
    private port: number | null = null;
    private localToken: string | null = null;
    private setupPromise: Promise<void> | null = null;
    private readyResolvers: Array<() => void> = [];

    /**
     * 初始化：获取端口与本地端点令牌，并注册变更监听。
     * 应在应用启动时调用一次。
     */
    async setup(): Promise<void> {
        if (this.setupPromise) return this.setupPromise;

        this.setupPromise = (async () => {
            const mod = getMod();
            if (!mod) return;

            mod.onPortChanged((newPort) => {
                this.port = newPort;
                if (newPort !== null) {
                    if (!this.localToken && mod.getLocalToken) {
                        void mod
                            .getLocalToken()
                            .then((token) => {
                                if (token) this.localToken = token;
                            })
                            .finally(() => {
                                if (this.hasRequiredCredentials()) {
                                    this.flushReadyResolvers();
                                }
                            });
                    } else if (this.hasRequiredCredentials()) {
                        this.flushReadyResolvers();
                    }
                }
            });

            const [port, token] = await Promise.all([
                mod.getPort(),
                mod.getLocalToken ? mod.getLocalToken() : Promise.resolve(null),
            ]);
            if (token) {
                this.localToken = token;
            }
            if (port !== null && this.port === null) {
                this.port = port;
            }
            if (this.hasRequiredCredentials()) {
                this.flushReadyResolvers();
            }
        })();

        return this.setupPromise;
    }

    /**
     * 返回一个 Promise，在代理端口（与本地令牌）均可用时 resolve。
     * 如果已就绪则立即 resolve。
     */
    async whenReady(): Promise<void> {
        if (this.hasRequiredCredentials()) return;
        if (!this.setupPromise) {
            void this.setup();
        }
        if (this.port !== null && !this.localToken) {
            const tokenFn = getMod()?.getLocalToken;
            if (tokenFn) {
                const token = await tokenFn();
                if (token) this.localToken = token;
            }
        }
        if (this.hasRequiredCredentials()) return;
        return new Promise<void>((resolve) => {
            this.readyResolvers.push(resolve);
        });
    }

    /** 代理服务器是否就绪 */
    isReady(): boolean {
        return this.port !== null;
    }

    /** 获取当前代理端口 */
    getPort(): number | null {
        return this.port;
    }

    /**
     * 构建代理 URL
     *
     * 将目标 URL 和自定义 headers 编码为本地代理服务器的查询参数。
     * 如果代理未就绪或 URL 不需要代理，返回原始 URL（优雅降级）。
     *
     * @param url 目标音频 URL
     * @param headers 需要附加的自定义 HTTP 头
     * @returns 代理 URL 或原始 URL
     *
     * @example
     * ```ts
     * const src = requestForwarder.buildProxyUrl(
     *     'https://example.com/audio.mp3',
     *     { 'Referer': 'https://example.com', 'Cookie': 'session=abc' }
     * );
     * audioElement.src = src;
     * ```
     */
    buildProxyUrl(url: string, headers?: Record<string, string>, publicOnly = false): string {
        if (!this.isReady() || !this.isProxyRequired(url)) {
            return url;
        }

        const params = new URLSearchParams();
        params.set('url', url);

        if (headers && Object.keys(headers).length > 0) {
            params.set('headers', JSON.stringify(headers));
        }
        if (publicOnly) {
            params.set('publicOnly', '1');
        }

        return `http://127.0.0.1:${this.port}/?${params.toString()}`;
    }

    /**
     * 为本地音频文件构建代理 URL（支持标准 HTTP 206 Range seek）。
     * 用于绕过移动端 WebView `asset://` / `asset.localhost` 拦截流无法稳定 seek 的限制。
     */
    buildLocalFileUrl(filePath: string): string | null {
        if (!filePath || this.port === null || !this.localToken) {
            return null;
        }
        const params = new URLSearchParams();
        params.set('path', filePath);
        params.set('token', this.localToken);
        return `http://127.0.0.1:${this.port}/local?${params.toString()}`;
    }

    /**
     * 判断 URL 是否需要走代理
     *
     * 仅 http/https 协议的 URL 需要代理，
     * blob:、data:、file: 等协议直接播放即可。
     * asset.localhost 是 WebView2 内部拦截域名（Tauri asset 协议），
     * 以及本机转发器自身地址（127.0.0.1:<port>），均不得再次套壳代理。
     */
    isProxyRequired(url: string): boolean {
        try {
            const parsed = new URL(url);
            if (parsed.hostname === 'asset.localhost') return false;
            if (
                (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
                this.port !== null &&
                parsed.port === String(this.port)
            ) {
                return false;
            }
            const protocol = parsed.protocol;
            return protocol === 'http:' || protocol === 'https:';
        } catch {
            return false;
        }
    }

    private hasRequiredCredentials(): boolean {
        if (this.port === null) return false;
        const mod = getMod();
        if (mod?.getLocalToken && !this.localToken) return false;
        return true;
    }

    private flushReadyResolvers(): void {
        for (const resolve of this.readyResolvers) {
            resolve();
        }
        this.readyResolvers = [];
    }
}

const requestForwarder = new RequestForwarder();
export default requestForwarder;
