import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RequestStatus } from '@common/constant';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import {
    loadDomesticChannels,
    openDomesticChannel,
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

    const visible = useMemo(
        () =>
            category === 'all' ? channels : channels.filter((item) => item.category === category),
        [category, channels],
    );

    useEffect(() => {
        onVisible(visible);
    }, [onVisible, visible]);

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
            </div>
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
                            }${openingId === channel.id ? ' is-active' : ''}`}
                            onClick={() => {
                                setOpeningId(channel.id);
                                void openDomesticChannel(channel)
                                    .then((opened) => onPlay(opened.station, opened.program))
                                    .finally(() => setOpeningId(''));
                            }}
                        >
                            <span>{channel.title}</span>
                            <small>
                                {channel.region || t(`radio.domestic_${channel.category}`)}
                            </small>
                        </button>
                    ))}
                </div>
            )}
        </section>
    );
}
