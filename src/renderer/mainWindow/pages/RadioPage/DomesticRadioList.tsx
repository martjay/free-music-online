import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RequestStatus } from '@common/constant';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import {
    loadDomesticChannels,
    loadDomesticProbeMemory,
    openDomesticChannel,
    orderDomesticChannels,
    probeDomesticChannel,
    saveDomesticProbeMemory,
    type DomesticCategory,
    type DomesticProbeMemory,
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
    const [memory, setMemory] = useState(loadDomesticProbeMemory);
    const [testingIds, setTestingIds] = useState<string[]>([]);
    const [probing, setProbing] = useState(false);
    const [probeDone, setProbeDone] = useState(0);
    const [probeTotal, setProbeTotal] = useState(0);
    const [probeSummary, setProbeSummary] = useState('');
    const probeRun = useRef(0);
    const memoryRef = useRef(memory);
    memoryRef.current = memory;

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
        const ordered = orderDomesticChannels(channels, memory);
        return category === 'all' ? ordered : ordered.filter((item) => item.category === category);
    }, [category, channels, memory]);

    const remember = (verdicts: DomesticProbeMemory['verdicts']) => {
        const snapshot = { ...verdicts };
        const next: DomesticProbeMemory = {
            verdicts: snapshot,
            order: orderDomesticChannels(channels, {
                verdicts: snapshot,
                order: memoryRef.current.order,
            }).map((item) => item.id),
        };
        memoryRef.current = next;
        saveDomesticProbeMemory(next);
        setMemory(next);
    };

    const markUnplayable = (id: string) => {
        if (memoryRef.current.verdicts[id] === 'bad') return;
        remember({ ...memoryRef.current.verdicts, [id]: 'bad' });
    };

    const toggleProbe = () => {
        if (probing) {
            probeRun.current += 1;
            setProbing(false);
            setTestingIds([]);
            return;
        }
        const run = ++probeRun.current;
        const queue = [...channels];
        setProbing(true);
        setProbeDone(0);
        setProbeTotal(queue.length);
        setProbeSummary('');
        const verdicts = { ...memoryRef.current.verdicts };
        let finished = 0;
        let bad = 0;
        const worker = async () => {
            while (probeRun.current === run) {
                const channel = queue.shift();
                if (!channel) return;
                setTestingIds((current) =>
                    current.includes(channel.id) ? current : [...current, channel.id],
                );
                const ok = await probeDomesticChannel(channel);
                if (probeRun.current !== run) return;
                verdicts[channel.id] = ok ? 'ok' : 'bad';
                if (!ok) bad += 1;
                finished += 1;
                setProbeDone(finished);
                setTestingIds((current) => current.filter((id) => id !== channel.id));
                remember(verdicts);
            }
        };
        void Promise.all([worker(), worker(), worker(), worker()]).then(() => {
            if (probeRun.current !== run) return;
            setTestingIds([]);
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
                                testingIds.includes(channel.id) ? ' is-testing' : ''
                            }${memory.verdicts[channel.id] === 'ok' ? ' is-playable' : ''}${
                                memory.verdicts[channel.id] === 'bad' ? ' is-unplayable' : ''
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
                                {testingIds.includes(channel.id)
                                    ? t('radio.probing_one')
                                    : memory.verdicts[channel.id] === 'bad'
                                      ? t('radio.unplayable')
                                      : memory.verdicts[channel.id] === 'ok'
                                        ? t('radio.playable')
                                        : channel.region || t(`radio.domestic_${channel.category}`)}
                            </small>
                        </button>
                    ))}
                </div>
            )}
        </section>
    );
}
