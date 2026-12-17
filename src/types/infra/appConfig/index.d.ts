import type { IShortCutMap } from '@appTypes/infra/shortCut';
interface IPoint {
    x: number;
    y: number;
}

interface ISize {
    width: number;
    height: number;
}

/** 可序列化的音频输出设备信息（替代不可序列化的 MediaDeviceInfo） */
export interface IAudioOutputDevice {
    deviceId: string;
    label: string;
    groupId: string;
}

interface _IAppConfig {
    '$schema-version': number;
    'normal.closeBehavior': 'exit_app' | 'minimize';
    'normal.maxHistoryLength': number;
    'normal.checkUpdate': boolean;
    /** 检查更新和下载安装包时优先走国内 GitHub 镜像 */
    'normal.useGithubMirror': boolean;
    'normal.musicListHideColumns': Array<'duration' | 'platform'>;
    'normal.language': string;

    /** 歌单内搜索区分大小写 */
    'playMusic.caseSensitiveInSearch': boolean;
    /** 搜索平台：lx 为固定五个平台，installed 只列出已启用插件 */
    'playMusic.searchSourceMode': 'lx' | 'installed';
    /** 默认播放音质 */
    'playMusic.defaultQuality': IMusic.IQualityKey;
    /** 官方榜用来搜索播放的插件 hash */
    'playMusic.officialChartPlugin': string;
    /** 搜索、歌手、歌单播放时优先使用的插件 hash，空表示跟随歌曲自己的平台 */
    'playMusic.defaultPlaybackPlugin': string;
    /** 默认播放音质缺失时 */
    'playMusic.whenQualityMissing': 'higher' | 'lower' | 'skip';
    /** 双击音乐列表时 */
    'playMusic.clickMusicList': 'normal' | 'replace';
    /** 播放失败时 */
    'playMusic.playError': 'pause' | 'skip' | 'retry_with_source';
    /** 输出设备 */
    'playMusic.audioOutputDevice': IAudioOutputDevice | null;
    /** 设备变化时 */
    'playMusic.whenDeviceRemoved': 'pause' | 'play';
    /** 音频短于设定时长时，出声前自动换平台 */
    'playMusic.rejectShortPreview': boolean;
    /** 触发自动换源的最长时长（秒） */
    'playMusic.shortPreviewLimitSec': number;
    /** 不喜欢规则，一行一条：歌名、@歌手、歌名@歌手 */
    'playMusic.dislikeRules': string;
    /** 启动后接着播放上次的歌 */
    'playMusic.startupAutoPlay': boolean;
    /** 播放时阻止系统休眠 */
    'playMusic.preventSleep': boolean;
    /** 播放缓存上限，单位 MB。缺省 512。 */
    'playMusic.cacheMaxMb': number;
    /** 播放缓存目录。空字符串使用应用默认缓存目录。 */
    'playMusic.cachePath': string;
    /** 自然播完后从队列移除 */
    'playMusic.autoCleanPlayed': boolean;
    /** 新歌加入歌单的位置 */
    'playMusic.addMusicPosition': 'top' | 'bottom';

    /** 电台：筛选码率 */
    'radio.bitrate': 'all' | '128' | '192' | '320';
    /** 电台：筛选国家和地区（ISO 3166-1 代码，空为全部） */
    'radio.countryCode': string;
    /** 电台：筛选语言（语言名称，空为全部） */
    'radio.language': string;

    /** [darwin only] 显示状态栏歌词 */
    'lyric.enableStatusBarLyric': boolean;
    /** 显示桌面歌词 */
    'lyric.enableDesktopLyric': boolean;
    /** 桌面歌词置顶 */
    'lyric.alwaysOnTop': boolean;
    /** 锁定桌面歌词 */
    'lyric.lockLyric': boolean;
    /** 桌面歌词多行显示 */
    'lyric.multiLine': boolean;
    /** 桌面歌词显示原文、翻译，或两者同时显示 */
    'lyric.lineContent': 'original' | 'translation' | 'both';
    /** 字体 */
    'lyric.fontData': FontData;
    /** 字体颜色 */
    'lyric.fontColor': string;
    /** 字体大小 */
    'lyric.fontSize': number;
    /** 描边颜色 */
    'lyric.strokeColor': string;
    /** 无歌词时自动联网搜索匹配 */
    'lyric.autoMatch': boolean;
    /** 歌词简体转繁体 */
    'lyric.traditional': boolean;

    /** 本机开放接口，默认关闭 */
    'openApi.enable': boolean;
    'openApi.port': number;
    /** 允许局域网访问。没有鉴权 */
    'openApi.allowLan': boolean;

    /** 是否启用本地快捷键 */
    'shortCut.enableLocal': boolean;
    /** 快捷键映射 */
    'shortCut.shortcuts': IShortCutMap;

    /** 下载路径 */
    'download.path': string;
    /** 默认下载音质 */
    'download.defaultQuality': IMusic.IQualityKey;
    /** 默认下载音质缺失时 */
    'download.whenQualityMissing': 'higher' | 'lower';
    /** 最多同时下载 */
    'download.concurrency': number;
    /** 下载文件名格式 */
    'download.filenameFormat': 'title-artist' | 'artist-title';
    /** 下载到过短试听时，保存前自动换平台 */
    'download.rejectShortPreview': boolean;
    /** 触发下载换平台的最长时长（秒） */
    'download.shortPreviewLimitSec': number;

    /** 是否自动升级插件 */
    'plugin.autoUpdatePlugin': boolean;
    /** 是否不检测插件版本 */
    'plugin.notCheckPluginVersion': boolean;

    /** 恢复歌单时行为 */
    'backup.resumeBehavior': 'append' | 'overwrite';
    /** URL */
    'backup.webdav.url': string;
    /** 用户名 */
    'backup.webdav.username': string;
    /** 密码 */
    'backup.webdav.password': string;

    /** 本地音乐：扫描目录列表（由 scan_folders 表管理，此项已废弃） */
    'localMusic.watchDir': string[];
    /** 本地音乐：排除路径列表（绝对路径，子路径也会被排除） */
    'localMusic.excludedPaths': string[];
    /** 本地音乐：最短时长过滤（秒），低于此值的文件在渲染进程侧过滤 */
    'localMusic.minDurationSec': number;

    /** 不需要用户配置的数据 */
    'private.mainWindowSize': ISize;
    'private.mainWindowPosition': IPoint;
    'private.mainWindowMaximized': boolean;
    'private.lyricWindowPosition': IPoint;
    'private.lyricWindowSize': ISize;

    'private.minimodeWindowPosition': IPoint;
    'private.minimodeWindowSize': ISize;
}

type PartialOrNull<T> = { [P in keyof T]?: T[P] | null };
export type IAppConfig = PartialOrNull<_IAppConfig>;
export type IAppConfigKey = keyof IAppConfig;

export type ConfigSource = 'main' | 'renderer';

/**
 * appConfig 模块对外暴露的只读能力接口。
 *
 * 用于其他 infra 模块通过 setup 注入来消费配置，
 * 而无需直接 import appConfig 单例。
 * bridge 与 renderer 侧均使用此接口。
 */
export interface IAppConfigReader {
    getConfig(): IAppConfig;
    getConfigByKey<T extends keyof IAppConfig>(key: T): IAppConfig[T];
    onConfigUpdated(
        cb: (patch: IAppConfig, config: IAppConfig, source: ConfigSource) => void,
    ): void;
    offConfigUpdated(
        cb: (patch: IAppConfig, config: IAppConfig, source: ConfigSource) => void,
    ): void;
}
