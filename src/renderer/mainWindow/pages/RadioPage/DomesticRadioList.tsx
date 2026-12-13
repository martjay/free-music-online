import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RequestStatus } from '@common/constant';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import {
    loadDomesticChannels,
    loadDomesticProbeVerdicts,
    openDomesticChannel,
    probeDomesticChannel,
    saveDomesticProbeVerdicts,
    type DomesticCategory,
    type IDomesticChannel,
} from './domesticRadio';
import type { IRadioBrowserMusicItem } from '@common/radioBrowser';

const FILTERS: Array<'all' | DomesticCategory> = [
    'all',
    'central',
    'music',
    'news',
    'traffic',
    'general',
];

export function DomesticRadioList({
    playingId,
    onPlay,
    onVisible,
}: {
    playingId?: string;
    onPlay: (station: IRadioBrowserMusicItem, program: string) => void;
    onVisible: (channels: IDomesticChannel[]) => void;
}) {
    const { t } = useTranslation();
    const [channels, setChannels] = useState<IDomesticChannel[]>([]);
    const [status, setStatus] = useState(RequestStatus.Pending);
    const [openingId, setOpeningId] = useState('');
    const [category, setCategory] = useState<(typeof FILTERS)[number]>('all');
    const [verdicts, setVerdicts] = useState(loadDomesticProbeVerdicts);
    const [probing, setProbing] = useState(false);
    const [probeDone, setProbeDone] = useState(0);
    const [probeTotal, setProbeTotal] = useState(0);
    const [probeSummary, setProbeSummary] = useState('');
    const probeRun = useRef(0);

    useEffect(() => {
        let cancelled = false;
        setStatus(RequestStatus.Pending);
        void loadDomesticChannels()
            .then((next) => {
                if (cancelled) return;
                setChannels(next);
                setStatus(next.length > 0 ? RequestStatus.Done : RequestStatus.Error);
            })
            .catch(() => {
                if (!cancelled) setStatus(RequestStatus.Error);
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const visible = useMemo(() => {
        const filtered =
            category === 'all' ? channels : channels.filter((item) => item.category === category);
        return filtered
            .map((item, index) => ({ item, index }))
            .sort((left, right) => {
                const rank = (id: string) => (verdicts[id] === 'bad' ? 1 : 0);
                return rank(left.item.id) - rank(right.item.id) || left.index - right.index;
            })
            .map((entry) => entry.item);
    }, [category, channels, verdicts]);

    const markUnplayable = (id: string) => {
        setVerdicts((current) => {
            if (current[id] === 'bad') return current;
            const next = { ...current, [id]: 'bad' as const };
            saveDomesticProbeVerdicts(next);
            return next;
        });
    };

    const toggleProbe = () => {
        if (probing) {
            probeRun.current += 1;
            setProbing(false);
            setVerdicts((current) => {
                saveDomesticProbeVerdicts(current);
                return current;
            });
            return;
        }
        const run = ++probeRun.current;
        const queue = [...channels];
        setProbing(true);
        setProbeDone(0);
        setProbeTotal(queue.length);
        setProbeSummary('');
        const next = { ...verdicts };
        let finished = 0;
        let bad = 0;
        const worker = async () => {
            while (probeRun.current === run) {
                const channel = queue.shift();
                if (!channel) return;
                const ok = await probeDomesticChannel(channel);
                if (probeRun.current !== run) return;
                next[channel.id] = ok ? 'ok' : 'bad';
                if (!ok) bad += 1;
                finished += 1;
                setProbeDone(finished);
                setVerdicts({ ...next });
            }
        };
        void Promise.all([worker(), worker(), worker(), worker()]).then(() => {
            if (probeRun.current !== run) return;
            saveDomesticProbeVerdicts(next);
            setProbing(false);
            setProbeSummary(bad > 0 ? t('radio.probe_done', { bad }) : t('radio.probe_clear'));
        });
    };

    useEffect(() => {
        onVisible(visible);
    }, [onVisible, visible]);

    useEffect(
        () => () => {
            probeRun.current += 1;
        },
        [],
    );

    return (
        <section className="p-radio-explorer__domestic" aria-label={t('radio.domestic')}>
            <div className="p-radio-explorer__domestic-chips" role="tablist">
                {FILTERS.map((key) => (
                    <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={category === key}
                        className={category === key ? 'is-active' : undefined}
                        onClick={() => setCategory(key)}
                    >
                        {t(`radio.domestic_${key}`)}
                    </button>
                ))}
                <button
                    type="button"
                    className="is-probe"
                    disabled={channels.length === 0}
                    onClick={toggleProbe}
                >
                    {probing ? t('radio.probe_stop') : t('radio.probe')}
                </button>
            </div>
            {probing || probeSummary ? (
                <p className="p-radio-explorer__domestic-probe">
                    {probing
                        ? t('radio.probe_progress', { done: probeDone, total: probeTotal })
                        : probeSummary}
                </p>
            ) : null}
            {status === RequestStatus.Pending ? (
                <StatusPlaceholder status={RequestStatus.Pending} />
            ) : status === RequestStatus.Error || channels.length === 0 ? (
                <StatusPlaceholder
                    status={RequestStatus.Done}
                    isEmpty
                    emptyTitle={t('radio.domestic_empty')}
                />
            ) : (
                <div className="p-radio-explorer__domestic-list">
                    {visible.map((channel) => (
                        <button
                            key={channel.id}
                            type="button"
                            className={`p-radio-explorer__domestic-item${
                                playingId === `domestic-${channel.id}` ? ' is-playing' : ''
                            }${openingId === channel.id ? ' is-active' : ''}${
                                verdicts[channel.id] === 'bad' ? ' is-unplayable' : ''
                            }`}
                            onClick={() => {
                                setOpeningId(channel.id);
                                void openDomesticChannel(channel)
                                    .then((opened) => onPlay(opened.station, opened.program))
                                    .catch(() => markUnplayable(channel.id))
                                    .finally(() => setOpeningId(''));
                            }}
                        >
                            <span>{channel.title}</span>
                            <small>
                                {verdicts[channel.id] === 'bad'
                                    ? t('radio.unplayable')
                                    : channel.region || t(`radio.domestic_${channel.category}`)}
                            </small>
                        </button>
                    ))}
                </div>
            )}
        </section>
    );
}
