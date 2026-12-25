import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { AudioLines, Mic, Speaker } from 'lucide-react';
import { getRuntimePlatform } from '@common/runtimePlatform';
import { tauriInvoke, tauriListen } from '@infra/tauriBridge/ipc';
import { searchRoute } from '../../../routes';
import { startWebCapture, type RecognizeMode } from './recognizeCapture';

interface RecognizeHit {
    title: string;
    artist: string;
    album: string;
    cover: string;
}

interface RecognizeTick {
    phase?: string;
    level?: number;
    elapsedMs?: number;
    hasSignal?: boolean;
}

type Phase = 'idle' | 'listening' | 'identifying' | 'found' | 'empty' | 'error';

const BARS = [0, 1, 2, 3, 4, 5, 6];

export default function RecognizeButton() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const panelId = useId();
    const rootRef = useRef<HTMLDivElement>(null);
    const sessionRef = useRef(0);
    const stopWebRef = useRef<(() => void) | null>(null);
    const platform = getRuntimePlatform();
    const nativeCapture = platform === 'windows';

    const [open, setOpen] = useState(false);
    const [mode, setMode] = useState<RecognizeMode>(nativeCapture ? 'playback' : 'mic');
    const [phase, setPhase] = useState<Phase>('idle');
    const [level, setLevel] = useState(0);
    const [hit, setHit] = useState<RecognizeHit | null>(null);
    const [message, setMessage] = useState('');
    const [usingSpeakerMic, setUsingSpeakerMic] = useState(false);

    const stopSession = useCallback(() => {
        sessionRef.current += 1;
        stopWebRef.current?.();
        stopWebRef.current = null;
        if (nativeCapture) {
            void tauriInvoke('recognize_stop').catch(() => {});
        }
    }, [nativeCapture]);

    const reset = useCallback(() => {
        stopSession();
        setPhase('idle');
        setLevel(0);
        setHit(null);
        setMessage('');
        setUsingSpeakerMic(false);
    }, [stopSession]);

    useEffect(() => () => stopSession(), [stopSession]);

    useEffect(() => {
        if (open) return;
        if (phase === 'listening' || phase === 'identifying') {
            reset();
        }
    }, [open, phase, reset]);

    useEffect(() => {
        if (!open) return;
        const onPointer = (event: PointerEvent) => {
            if (!rootRef.current?.contains(event.target as Node)) {
                setOpen(false);
            }
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        window.addEventListener('pointerdown', onPointer);
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener('pointerdown', onPointer);
            window.removeEventListener('keydown', onKey);
        };
    }, [open]);

    const applyHit = useCallback((next: RecognizeHit | null, session: number) => {
        if (session !== sessionRef.current) return;
        if (!next?.title) {
            setPhase('empty');
            setLevel(0);
            return;
        }
        setHit(next);
        setPhase('found');
        setLevel(0);
    }, []);

    const fail = useCallback(
        (error: unknown, session: number) => {
            if (session !== sessionRef.current) return;
            const text = error instanceof Error ? error.message : String(error ?? '');
            if (text.includes('CANCELLED') || text.includes('AbortError')) return;
            if (text.includes('NotAllowedError') || text.includes('Permission')) {
                setMessage(t('search.recognize_denied'));
            } else if (text.includes('NO_MATCH')) {
                setPhase('empty');
                setLevel(0);
                return;
            } else if (text) {
                setMessage(text);
            } else {
                setMessage(t('search.recognize_failed'));
            }
            setPhase('error');
            setLevel(0);
        },
        [t],
    );

    const start = useCallback(() => {
        stopSession();
        const session = sessionRef.current;
        setHit(null);
        setMessage('');
        setUsingSpeakerMic(false);
        setPhase('listening');
        setLevel(0.08);

        if (nativeCapture) {
            let unlisten: (() => void) | null = null;
            void tauriListen<RecognizeTick>('recognize-tick', (tick) => {
                if (session !== sessionRef.current) return;
                setLevel(typeof tick.level === 'number' ? tick.level : 0);
                setPhase(
                    tick.phase === 'identifying' || tick.hasSignal ? 'identifying' : 'listening',
                );
            }).then((dispose) => {
                unlisten = dispose;
                if (session !== sessionRef.current) dispose();
            });
            void tauriInvoke<RecognizeHit>('recognize_start', {
                mode: mode === 'mic' ? 'mic' : 'loopback',
            })
                .then((result) => applyHit(result, session))
                .catch((error) => fail(error, session))
                .finally(() => unlisten?.());
            return;
        }

        if (mode === 'playback' && platform === 'android') {
            setUsingSpeakerMic(true);
        }
        void startWebCapture(
            mode,
            (tick) => {
                if (session !== sessionRef.current) return;
                setLevel(tick.level);
                setPhase(tick.hasSignal ? 'identifying' : 'listening');
            },
            (pcm, probeIndex) => {
                if (session !== sessionRef.current) return;
                setPhase('identifying');
                void tauriInvoke<RecognizeHit | null>('recognize_pcm', { pcmBase64: pcm })
                    .then((result) => {
                        if (result?.title) {
                            stopWebRef.current?.();
                            stopWebRef.current = null;
                            applyHit(result, session);
                        } else if (probeIndex === 2 && session === sessionRef.current) {
                            setPhase('empty');
                            setLevel(0);
                            stopWebRef.current?.();
                            stopWebRef.current = null;
                        }
                    })
                    .catch((error) => fail(error, session));
            },
        )
            .then((handle) => {
                if (session !== sessionRef.current) {
                    handle.stop();
                    return;
                }
                stopWebRef.current = handle.stop;
                if (handle.fellBackToMic) setUsingSpeakerMic(true);
            })
            .catch((error) => fail(error, session));
    }, [applyHit, fail, mode, nativeCapture, platform]);

    const openResult = useCallback(() => {
        if (!hit) return;
        const query = [hit.title, hit.artist].filter(Boolean).join(' ');
        setOpen(false);
        navigate(searchRoute(query));
    }, [hit, navigate]);

    const hint =
        mode === 'mic'
            ? t('search.recognize_hint_mic')
            : platform === 'windows'
              ? t('search.recognize_hint_playback')
              : platform === 'android'
                ? t('search.recognize_hint_phone')
                : t('search.recognize_hint_mac');

    return (
        <div className={`l-topbar__recognize${open ? ' is-open' : ''}`} ref={rootRef}>
            <button
                type="button"
                className={`l-topbar__recognize-btn${phase === 'listening' || phase === 'identifying' ? ' is-live' : ''}`}
                aria-expanded={open}
                aria-controls={panelId}
                title={t('search.recognize')}
                onClick={() => setOpen((value) => !value)}
            >
                <AudioLines size={16} />
            </button>
            {open ? (
                <div className="l-topbar__recognize-panel" id={panelId} role="dialog">
                    <div className="l-topbar__recognize-head">
                        <span>{t('search.recognize')}</span>
                        {phase !== 'idle' ? (
                            <button type="button" onClick={reset}>
                                {t('search.recognize_again')}
                            </button>
                        ) : null}
                    </div>
                    <div className="l-topbar__recognize-modes" role="tablist">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={mode === 'mic'}
                            className={mode === 'mic' ? 'is-selected' : ''}
                            onClick={() => {
                                reset();
                                setMode('mic');
                            }}
                        >
                            <Mic size={14} />
                            {t('search.recognize_mic')}
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={mode === 'playback'}
                            className={mode === 'playback' ? 'is-selected' : ''}
                            onClick={() => {
                                reset();
                                setMode('playback');
                            }}
                        >
                            <Speaker size={14} />
                            {t('search.recognize_playback')}
                        </button>
                    </div>

                    {phase === 'found' && hit ? (
                        <button
                            type="button"
                            className="l-topbar__recognize-hit"
                            onClick={openResult}
                        >
                            {hit.cover ? (
                                <img src={hit.cover} alt="" />
                            ) : (
                                <span className="l-topbar__recognize-cover" />
                            )}
                            <span>
                                <strong>{hit.title}</strong>
                                <em>{[hit.artist, hit.album].filter(Boolean).join(' · ')}</em>
                            </span>
                            <span className="l-topbar__recognize-go">
                                {t('search.recognize_find')}
                            </span>
                        </button>
                    ) : (
                        <div
                            className={`l-topbar__recognize-stage${phase === 'listening' || phase === 'identifying' ? ' is-live' : ''}`}
                            style={{ ['--recognize-level' as string]: String(level) }}
                        >
                            <span className="l-topbar__recognize-ring" />
                            <span className="l-topbar__recognize-ring l-topbar__recognize-ring--late" />
                            <span className="l-topbar__recognize-orb">
                                {mode === 'mic' ? <Mic size={18} /> : <Speaker size={18} />}
                            </span>
                            <span className="l-topbar__recognize-bars" aria-hidden="true">
                                {BARS.map((bar) => (
                                    <i key={bar} style={{ ['--bar' as string]: String(bar) }} />
                                ))}
                            </span>
                        </div>
                    )}

                    <p className="l-topbar__recognize-copy">
                        {phase === 'found'
                            ? t('search.recognize_found')
                            : phase === 'empty'
                              ? t('search.recognize_empty')
                              : phase === 'error'
                                ? message || t('search.recognize_failed')
                                : phase === 'identifying'
                                  ? t('search.recognize_identifying')
                                  : phase === 'listening'
                                    ? usingSpeakerMic
                                        ? t('search.recognize_hint_phone')
                                        : t('search.recognize_listening')
                                    : hint}
                    </p>

                    {phase === 'listening' || phase === 'identifying' ? (
                        <button
                            type="button"
                            className="l-topbar__recognize-action"
                            onClick={reset}
                        >
                            {t('search.recognize_stop')}
                        </button>
                    ) : (
                        <button
                            type="button"
                            className="l-topbar__recognize-action"
                            onClick={start}
                        >
                            {phase === 'idle'
                                ? t('search.recognize_start')
                                : t('search.recognize_again')}
                        </button>
                    )}
                </div>
            ) : null}
        </div>
    );
}
