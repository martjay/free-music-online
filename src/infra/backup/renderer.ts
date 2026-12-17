/**
 * backup — 渲染进程层
 *
 * 无状态，仅封装桥接 API 为类型安全的函数。
 */
import type { RestoreMode, IBackupResult, IBackupProgress } from '@appTypes/infra/backup';
import { CONTEXT_BRIDGE_KEY } from './common/constant';

interface WebdavAuth {
    url: string;
    username: string;
    password: string;
}

interface IMod {
    backupToFile(filePath: string): Promise<IBackupResult>;
    restoreFromFile(filePath: string, mode: RestoreMode): Promise<IBackupResult>;
    backupToWebDAV(auth?: WebdavAuth): Promise<IBackupResult>;
    restoreFromWebDAV(mode: RestoreMode, auth?: WebdavAuth): Promise<IBackupResult>;
    testWebDAV(auth?: WebdavAuth): Promise<IBackupResult>;
    onProgress(cb: (progress: IBackupProgress) => void): () => void;
}

const mod = window[CONTEXT_BRIDGE_KEY as any] as unknown as IMod;

const backup = {
    backupToFile: mod.backupToFile.bind(mod),
    restoreFromFile: mod.restoreFromFile.bind(mod),
    backupToWebDAV: mod.backupToWebDAV.bind(mod),
    restoreFromWebDAV: mod.restoreFromWebDAV.bind(mod),
    testWebDAV: mod.testWebDAV.bind(mod),
    onProgress: mod.onProgress.bind(mod),
};

export default backup;
