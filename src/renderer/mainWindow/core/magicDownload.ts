import { useEffect, useState } from 'react';

const STORAGE_KEY = 'magic-download:v1';
const UNLOCK_EVENT = 'magic-download-unlocked';

let memoryUnlocked = false;

export function isMagicDownloadUnlocked(): boolean {
    if (memoryUnlocked) return true;
    try {
        return localStorage.getItem(STORAGE_KEY) === '1';
    } catch {
        return false;
    }
}

export function unlockMagicDownload(): void {
    memoryUnlocked = true;
    try {
        localStorage.setItem(STORAGE_KEY, '1');
    } catch {
        // 隐私模式写不进本地存储，这次启动仍保持解锁
    }
    window.dispatchEvent(new Event(UNLOCK_EVENT));
}

export function lockMagicDownload(): void {
    memoryUnlocked = false;
    try {
        localStorage.removeItem(STORAGE_KEY);
    } catch {
        // 清不掉本地记录时，至少这次启动重新锁上
    }
    window.dispatchEvent(new Event(UNLOCK_EVENT));
}

export function useMagicDownloadUnlocked(): boolean {
    const [unlocked, setUnlocked] = useState(isMagicDownloadUnlocked);

    useEffect(() => {
        const sync = () => setUnlocked(isMagicDownloadUnlocked());
        window.addEventListener(UNLOCK_EVENT, sync);
        window.addEventListener('storage', sync);
        return () => {
            window.removeEventListener(UNLOCK_EVENT, sync);
            window.removeEventListener('storage', sync);
        };
    }, []);

    return unlocked;
}
