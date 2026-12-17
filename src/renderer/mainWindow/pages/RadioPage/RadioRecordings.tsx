import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Circle, FolderOpen, Pause, Play, Square, Trash2, X } from 'lucide-react';
import { cn } from '@common/cn';
import fsUtil from '@infra/fsUtil/renderer';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import {
    radioAudioPlayer,
    useRadioCurrentStation,
    useRadioPlaybackState,
    useRadioVolume,
} from './services/radioAudioPlayer';
import {
    deleteRadioRecording,
    listRadioRecordings,
    openRadioRecordingFolder,
    radioRecordingDirectory,
    setRadioRecordingsOpen,
    toggleRadioRecording,
    useRadioRecording,
    useRadioRecordingsOpen,
    type RadioRecordingFile,
} from './services/radioRecorder';

function formatClock(total: number): string {
    if (!Number.isFinite(total) || total < 0) return '00:00';
    const sec = Math.floor(total);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const p = (value: number) => String(value).padStart(2, '0');
    return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function formatSize(size: number): string {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function RadioRecordControls({
    compact = false,
    className,
}: {
    compact?: boolean;
    className?: string;
}) {
    const { t } = useTranslation();
    const recording = useRadioRecording();
    const open = useRadioRecordingsOpen();
    const station = useRadioCurrentStation();
    const playback = useRadioPlaybackState();
    const canStart = playback === 'playing' || playback === 'buffering';
    const clock = formatClock(recording.elapsedSec);

    return (
        <>
            <button
                type="button"
                className={cn(className, recording.active && 'is-recording')}
                disabled={recording.saving || (!recording.active && !canStart)}
                aria-pressed={recording.active}
                title={
                    recording.saving
                        ? t('radio.record_saving')
                        : recording.active
                          ? t('radio.record_stop', { time: clock })
                          : t('radio.record_start')
                }
                aria-label={
                    recording.active
                        ? t('radio.record_stop', { time: clock })
                        : t('radio.record_start')
                }
                onClick={() => void toggleRadioRecording(station?.title ?? '')}
            >
                {recording.active ? <Square size={12} fill="currentColor" /> : <Circle size={14} />}
            </button>
            {recording.active && !compact ? (
                <span className="p-radio-explorer__rec-time">{clock}</span>
            ) : null}
            <button
                type="button"
                className={cn(className, open && 'is-active')}
                aria-pressed={open}
                title={t('radio.recordings')}
                aria-label={t('radio.recordings')}
                onClick={() => setRadioRecordingsOpen(!open)}
            >
                <FolderOpen size={compact ? 15 : 16} />
            </button>
        </>
    );
}

export function RadioRecordingsPanel() {
    const { t } = useTranslation();
    const open = useRadioRecordingsOpen();
    const recording = useRadioRecording();
    const radioState = useRadioPlaybackState();
    const volume = useRadioVolume();
    const [files, setFiles] = useState<RadioRecordingFile[]>([]);
    const [current, setCurrent] = useState<RadioRecordingFile | null>(null);
    const [playing, setPlaying] = useState(false);
    const [time, setTime] = useState(0);
    const [duration, setDuration] = useState(0);
    const audioRef = useRef<HTMLAudioElement>(null);
    const dir = radioRecordingDirectory();

    const refresh = useCallback(() => {
        void listRadioRecordings().then(setFiles);
    }, []);

    useEffect(() => {
        if (!open) return;
        refresh();
    }, [open, recording.active, recording.saving, refresh]);

    useEffect(() => {
        if (radioState === 'playing' || radioState === 'buffering') {
            audioRef.current?.pause();
        }
    }, [radioState]);

    useEffect(() => {
        const audio = audioRef.current;
        if (audio) audio.volume = volume;
    }, [volume, open]);

    useEffect(() => {
        if (open) return;
        const audio = audioRef.current;
        if (!audio) return;
        audio.pause();
        audio.removeAttribute('src');
        setPlaying(false);
        setCurrent(null);
        setTime(0);
        setDuration(0);
    }, [open]);

    const playFile = useCallback(
        async (file: RadioRecordingFile) => {
            const audio = audioRef.current;
            if (!audio) return;
            if (recording.active) return;
            if (current?.path === file.path && audio.src) {
                if (audio.paused) {
                    radioAudioPlayer.pause();
                    await audio.play().catch(() => {});
                } else {
                    audio.pause();
                }
                return;
            }
            radioAudioPlayer.pause();
            const url = await fsUtil.pathToPlayableUrl(file.path);
            audio.src = url;
            setCurrent(file);
            setTime(0);
            setDuration(0);
            await audio.play().catch(() => {});
        },
        [current?.path, recording.active],
    );

    const removeFile = useCallback(
        (file: RadioRecordingFile) => {
            showModal('ConfirmModal', {
                title: t('radio.recordings_delete'),
                message: file.name,
                confirmText: t('common.delete'),
                confirmDanger: true,
                onConfirm: async () => {
                    if (current?.path === file.path) {
                        const audio = audioRef.current;
                        audio?.pause();
                        audio?.removeAttribute('src');
                        setCurrent(null);
                        setPlaying(false);
                        setTime(0);
                        setDuration(0);
                    }
                    await deleteRadioRecording(file.path);
                    refresh();
                },
            });
        },
        [current?.path, refresh, t],
    );

    if (!open) return null;

    const finiteDuration = Number.isFinite(duration) && duration > 0;

    return (
        <aside
            className="p-radio-explorer__favorites p-radio-explorer__recordings"
            aria-label={t('radio.recordings')}
        >
            <header>
                <div>
                    <Circle size={16} />
                    <strong>{t('radio.recordings')}</strong>
                </div>
                <div className="p-radio-explorer__drawer-header-actions">
                    <button
                        type="button"
                        className="p-radio-explorer__rec-open"
                        title={t('radio.recordings_open')}
                        onClick={() => void openRadioRecordingFolder()}
                    >
                        <FolderOpen size={14} />
                        {t('radio.recordings_open')}
                    </button>
                    <button
                        type="button"
                        onClick={() => setRadioRecordingsOpen(false)}
                        aria-label={t('common.close')}
                    >
                        <X size={15} />
                    </button>
                </div>
            </header>
            <p className="p-radio-explorer__rec-path" title={dir}>
                {dir}
            </p>
            {files.length === 0 ? (
                <p>{t('radio.recordings_empty')}</p>
            ) : (
                <div className="p-radio-explorer__favorite-list p-radio-explorer__rec-list">
                    {files.map((file) => {
                        const selected = current?.path === file.path;
                        return (
                            <div key={file.path} className={selected ? 'is-current' : undefined}>
                                <button type="button" onClick={() => void playFile(file)}>
                                    <strong title={file.name}>{file.name}</strong>
                                    <span>{formatSize(file.size)}</span>
                                </button>
                                <button
                                    type="button"
                                    aria-label={t('radio.recordings_delete')}
                                    title={t('radio.recordings_delete')}
                                    onClick={() => removeFile(file)}
                                >
                                    <Trash2 size={13} />
                                </button>
                            </div>
                        );
                    })}
                </div>
            )}
            <footer className="p-radio-explorer__rec-player">
                <audio
                    ref={audioRef}
                    preload="metadata"
                    onPlay={() => setPlaying(true)}
                    onPause={() => setPlaying(false)}
                    onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
                    onDurationChange={(event) => setDuration(event.currentTarget.duration)}
                    onEnded={() => {
                        setPlaying(false);
                        setTime(0);
                    }}
                />
                <button
                    type="button"
                    disabled={!current}
                    aria-label={playing ? t('playback.pause') : t('playback.play')}
                    title={playing ? t('playback.pause') : t('playback.play')}
                    onClick={() => {
                        const audio = audioRef.current;
                        if (!audio || !current) return;
                        if (audio.paused) {
                            radioAudioPlayer.pause();
                            void audio.play().catch(() => {});
                        } else {
                            audio.pause();
                        }
                    }}
                >
                    {playing ? (
                        <Pause size={16} fill="currentColor" />
                    ) : (
                        <Play size={16} fill="currentColor" />
                    )}
                </button>
                <input
                    type="range"
                    min={0}
                    max={finiteDuration ? duration : 0}
                    step={0.1}
                    value={finiteDuration ? Math.min(time, duration) : 0}
                    disabled={!finiteDuration}
                    aria-label={t('radio.recordings_playing')}
                    onChange={(event) => {
                        const audio = audioRef.current;
                        if (!audio) return;
                        const next = Number(event.target.value);
                        audio.currentTime = next;
                        setTime(next);
                    }}
                />
                <span>
                    {formatClock(time)} / {formatClock(finiteDuration ? duration : 0)}
                </span>
            </footer>
        </aside>
    );
}
