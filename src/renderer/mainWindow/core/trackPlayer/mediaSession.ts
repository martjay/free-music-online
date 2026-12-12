function getMediaSession(): MediaSession | null {
    if (typeof navigator === 'undefined') return null;
    const session = navigator.mediaSession;
    if (!session || typeof session.setActionHandler !== 'function') {
        return null;
    }
    return session;
}

export function bindMediaSessionHandlers(
    handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler | null>>,
): void {
    const session = getMediaSession();
    if (!session) return;
    for (const [action, handler] of Object.entries(handlers)) {
        try {
            session.setActionHandler(action as MediaSessionAction, handler ?? null);
        } catch {
            // Some WebViews expose mediaSession but reject individual actions.
        }
    }
}

export function setMediaSessionMetadata(init: MediaMetadataInit | null): void {
    const session = getMediaSession();
    if (!session) return;
    try {
        if (init === null || typeof MediaMetadata === 'undefined') {
            session.metadata = null;
            return;
        }
        session.metadata = new MediaMetadata(init);
    } catch {
        // Android WebView may not implement MediaMetadata.
    }
}

export function setMediaSessionPlaybackState(state: MediaSessionPlaybackState): void {
    const session = getMediaSession();
    if (!session) return;
    try {
        session.playbackState = state;
    } catch {
        // playbackState is optional on incomplete mediaSession stubs.
    }
}

/** Windows 任务栏看不到进度时，会以为播放已经停了，再发一次暂停。 */
export function setMediaSessionPosition(
    position: number,
    duration: number,
    playbackRate: number,
): void {
    const session = getMediaSession();
    if (!session || typeof session.setPositionState !== 'function') return;
    if (!Number.isFinite(duration) || duration <= 0) return;
    if (!Number.isFinite(position) || position < 0) return;
    const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
    try {
        session.setPositionState({
            duration,
            playbackRate: rate,
            position: Math.min(position, duration),
        });
    } catch {
        // position 超过时长时会抛 InvalidStateError。
    }
}
