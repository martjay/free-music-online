import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import FilterChipRow from './FilterChipRow';
import { RadioRecordControls, RadioRecordingsPanel } from './RadioRecordings';
import { setRadioRecordingsOpen } from './services/radioRecorder';
import { useNavigate } from 'react-router';
import {
    AlertTriangle,
    ArrowLeft,
    Bookmark,
    History,
    Lock,
    Maximize2,
    Minimize2,
    Minus,
    Pause,
    Play,
    Radio,
    Search,
    SkipBack,
    SkipForward,
    Square,
    Trash2,
    Unlock,
    Volume1,
    Volume2,
    VolumeX,
    Waypoints,
    X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RequestStatus } from '@common/constant';
import { compositeKey } from '@common/mediaKey';
import {
    RADIO_BITRATE_FILTERS,
    RADIO_BROWSER_PLATFORM,
    RADIO_BROWSER_WEBSITE,
    type IRadioBrowserMusicItem,
} from '@common/radioBrowser';
import {
    getCountryTagCounts,
    peekCountryTagCounts,
    type IRadioFacetOption,
    type IRadioStationFilters,
} from '@infra/radioBrowser/renderer';
import {
    applyCustomRadioProxy,
    setRadioProxyMode,
    setRadioProxyRouteBroken,
    useRadioProxy,
    useRadioProxyRouteBroken,
} from '@infra/radioBrowser/proxy';
import systemUtil from '@infra/systemUtil/renderer';
import appConfig from '@infra/appConfig/renderer';
import musicSheet, { useRadioFavorites, useRadioIsFavorite } from '@infra/musicSheet/renderer';
import { isMobileApp } from '@common/runtimePlatform';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { useLongPressContextMenu } from '@renderer/common/hooks/useLongPressContextMenu';
import { RoutePaths } from '../../routes';
import { A } from '../../components/ui/A';
import { showContextMenu } from '../../components/ui/ContextMenu/contextMenuManager';
import {
    radioAudioPlayer,
    useRadioCurrentStation,
    useRadioPlaybackError,
    useRadioPlaybackState,
    useRadioVolume,
} from './services/radioAudioPlayer';
import {
    useRadioHistory,
    removeFromRadioHistory,
    clearRadioHistory,
} from './services/radioHistory';
import { buildRadioSceneNodes } from './data/sceneLayout';
import StationPager from './StationPager';
import { useRadioExplorer, useRadioSearch } from './useRadioExplorer';
import { DomesticRadioList } from './DomesticRadioList';
import { openDomesticChannel, type IDomesticChannel } from './domesticRadio';
import {
    loadWorldProbeVerdicts,
    probeWorldStation,
    saveWorldProbeVerdicts,
    type WorldProbeVerdicts,
} from './worldProbe';
import { formatCountryName, formatLanguageName } from './utils/geoLanguageMap';
import './index.scss';

function stationKey(station: Pick<IRadioBrowserMusicItem, 'platform' | 'id'>): string {
    return compositeKey(station.platform, String(station.id));
}

export default function RadioPage() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const radioStation = useRadioCurrentStation();
    const radioState = useRadioPlaybackState();
    const playError = useRadioPlaybackError();
    const favorites = useRadioFavorites();
    const volume = useRadioVolume();
    const prevVolumeRef = useRef(1);
    const tuneGenerationRef = useRef(0);

    const [catalog, setCatalog] = useState<'world' | 'domestic'>('world');
    const [domesticProgram, setDomesticProgram] = useState('');
    const [domesticVisible, setDomesticVisible] = useState<IDomesticChannel[]>([]);
    const [configBitrate] = useConfigValue('radio.bitrate');
    const [configCountryCode, setConfigCountryCode] = useConfigValue('radio.countryCode');
    const [configLanguage] = useConfigValue('radio.language');
    const [activeGenreTag, setActiveGenreTag] = useState('');
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(50);

    const filters = useMemo<IRadioStationFilters>(() => {
        const bitrateTarget =
            RADIO_BITRATE_FILTERS.find((item) => item.key === (configBitrate || 'all')) ??
            RADIO_BITRATE_FILTERS[0];
        return {
            countryCode: configCountryCode || undefined,
            language: configLanguage || undefined,
            tag: activeGenreTag || undefined,
            bitrateMin: bitrateTarget.min,
            bitrateMax: bitrateTarget.max,
        };
    }, [configBitrate, configCountryCode, configLanguage, activeGenreTag]);
    const filterKey = JSON.stringify(filters);
    const filterKeyRef = useRef(filterKey);
    if (filterKeyRef.current !== filterKey) {
        filterKeyRef.current = filterKey;
        if (page !== 1) setPage(1);
    }

    const [selectedKey, setSelectedKey] = useState<string | null>(null);
    const [failedKeys, setFailedKeys] = useState<string[]>([]);
    const [probeVerdicts, setProbeVerdicts] = useState<WorldProbeVerdicts>(loadWorldProbeVerdicts);
    const [probing, setProbing] = useState(false);
    const [probeDone, setProbeDone] = useState(0);
    const [probeTotal, setProbeTotal] = useState(0);
    const [probeSummary, setProbeSummary] = useState('');
    const [testingIds, setTestingIds] = useState<string[]>([]);
    const probeRun = useRef(0);
    const [injectedStation, setInjectedStation] = useState<IRadioBrowserMusicItem | null>(null);
    const radioProxy = useRadioProxy();
    const proxyRouteBroken = useRadioProxyRouteBroken();
    const [proxyDialogOpen, setProxyDialogOpen] = useState(false);
    const [proxyDraft, setProxyDraft] = useState('');
    const [proxyError, setProxyError] = useState(false);
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [favoritesOpen, setFavoritesOpen] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);
    const historyList = useRadioHistory();
    const [locked, setLocked] = useState(false);
    const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement);

    const proxyReplayReadyRef = useRef(false);
    useEffect(() => {
        if (!proxyReplayReadyRef.current) {
            proxyReplayReadyRef.current = true;
            return;
        }
        setRadioProxyRouteBroken(false);
        radioAudioPlayer.replayCurrent();
    }, [radioProxy.mode, radioProxy.customUrl]);

    const { stations, isEnd, facets, status, retry } = useRadioExplorer(filters, page, pageSize);
    const { results: searchResults, status: searchStatus } = useRadioSearch(
        searchQuery,
        searchOpen,
    );

    const allStations = useMemo(() => {
        if (
            !injectedStation ||
            stations.some((station) => stationKey(station) === stationKey(injectedStation))
        ) {
            return stations;
        }
        return [injectedStation, ...stations];
    }, [injectedStation, stations]);
    const worldStations = useMemo(() => {
        const failed = new Set(failedKeys);
        for (const [key, verdict] of Object.entries(probeVerdicts)) {
            if (verdict === 'bad') failed.add(key);
        }
        if (failed.size === 0) return allStations;
        return [...allStations].sort(
            (a, b) => Number(failed.has(stationKey(a))) - Number(failed.has(stationKey(b))),
        );
    }, [allStations, failedKeys, probeVerdicts]);
    const nodes = useMemo(() => buildRadioSceneNodes(worldStations), [worldStations]);
    useEffect(() => {
        radioAudioPlayer.setPlaylist(worldStations);
    }, [worldStations]);
    const nodeByKey = useMemo(() => new Map(nodes.map((node) => [node.key, node])), [nodes]);
    useEffect(() => {
        if (status === RequestStatus.Done && stations.length === 0 && page > 1) {
            setPage((current) => Math.max(1, current - 1));
        }
    }, [page, stations.length, status]);
    const countryChoices = facets.countries;
    const [countryTags, setCountryTags] = useState<IRadioFacetOption[] | null>(null);
    useEffect(() => {
        const code = (configCountryCode || '').trim().toUpperCase();
        if (!code) {
            setCountryTags(null);
            return;
        }
        let cancelled = false;
        setCountryTags(peekCountryTagCounts(code));
        void getCountryTagCounts(code).then((tags) => {
            if (!cancelled) setCountryTags(tags);
        });
        return () => {
            cancelled = true;
        };
    }, [configCountryCode]);
    const officialTags = useMemo(() => {
        if (!configCountryCode) return facets.tags;
        if (!countryTags) return [];
        if (!activeGenreTag || countryTags.some((tag) => tag.value === activeGenreTag)) {
            return countryTags;
        }
        const selected = countryTags.find((tag) => tag.value === activeGenreTag);
        return [
            selected ?? { value: activeGenreTag, label: activeGenreTag, count: -1 },
            ...countryTags,
        ];
    }, [activeGenreTag, configCountryCode, countryTags, facets.tags]);
    const listedTotal = useMemo(() => {
        if (filters.bitrateMin != null || filters.bitrateMax != null || filters.language) {
            return null;
        }
        if (filters.countryCode && filters.tag) {
            return countryTags?.find((tag) => tag.value === filters.tag)?.count ?? null;
        }
        if (filters.countryCode) {
            return (
                facets.countries.find(
                    (country) => country.value.toUpperCase() === filters.countryCode?.toUpperCase(),
                )?.count ?? null
            );
        }
        if (filters.tag) {
            return facets.tags.find((tag) => tag.value === filters.tag)?.count ?? null;
        }
        if (facets.countries.length === 0) return null;
        return facets.countries.reduce((sum, country) => sum + country.count, 0);
    }, [countryTags, facets.countries, facets.tags, filters]);

    const playingKey = radioStation
        ? compositeKey(radioStation.platform, String(radioStation.id))
        : null;
    const selectedStation = selectedKey ? (nodeByKey.get(selectedKey)?.station ?? null) : null;
    const domesticLive =
        radioStation && String(radioStation.id).startsWith('domestic-') ? radioStation : null;
    const hudStation = catalog === 'domestic' ? domesticLive : selectedStation;
    const selectedFavorite = useRadioIsFavorite(
        hudStation ?? { platform: RADIO_BROWSER_PLATFORM, id: '' },
    );
    const isPlaying = radioState === 'playing';

    const VolumeIcon = volume === 0 ? VolumeX : volume < 0.4 ? Volume1 : Volume2;

    const handleExit = useCallback(() => {
        radioAudioPlayer.stop();
        if (typeof navigation !== 'undefined' && (navigation as any).canGoBack) {
            window.history.back();
        } else if (window.history.state && window.history.state.idx > 0) {
            navigate(-1);
        } else {
            navigate(`/${RoutePaths.RecommendSheets}`);
        }
    }, [navigate]);

    // 退出电台页面时停止播放并释放音频资源
    useEffect(() => {
        return () => {
            radioAudioPlayer.stop();
        };
    }, []);

    const handleMinimize = useCallback(() => {
        systemUtil.minimizeWindow();
    }, []);

    const handleMaximize = useCallback(() => {
        systemUtil.toggleMaximize();
    }, []);

    const handleClose = useCallback(() => {
        if (appConfig.getConfigByKey('normal.closeBehavior') === 'exit_app') {
            systemUtil.exitApp();
        } else {
            systemUtil.minimizeWindow(true);
        }
    }, []);

    const toggleFullscreen = useCallback(async () => {
        try {
            if (!document.fullscreenElement) {
                await document.documentElement.requestFullscreen?.();
            } else {
                await document.exitFullscreen?.();
            }
        } catch {
            // ignore if unsupported
        }
    }, []);

    const toggleMute = useCallback(() => {
        if (volume === 0) {
            radioAudioPlayer.setVolume(prevVolumeRef.current || 1);
        } else {
            prevVolumeRef.current = volume;
            radioAudioPlayer.setVolume(0);
        }
    }, [volume]);

    useEffect(() => {
        const handler = () => {
            setIsFullscreen(!!document.fullscreenElement);
        };
        document.addEventListener('fullscreenchange', handler);
        return () => document.removeEventListener('fullscreenchange', handler);
    }, []);

    useEffect(() => {
        if (selectedKey && nodeByKey.has(selectedKey)) return;
        if (playingKey && nodeByKey.has(playingKey)) {
            setSelectedKey(playingKey);
            return;
        }
        const first = nodes[0];
        if (first) setSelectedKey(first.key);
    }, [nodeByKey, nodes, playingKey, selectedKey]);

    useEffect(() => {
        return () => {
            tuneGenerationRef.current++;
            probeRun.current += 1;
        };
    }, []);

    const rememberVerdicts = useCallback((verdicts: WorldProbeVerdicts) => {
        saveWorldProbeVerdicts(verdicts);
        setProbeVerdicts(verdicts);
    }, []);

    const startWorldProbe = useCallback(
        (mode: 'pending' | 'failed' | 'all') => {
            const failed = new Set(failedKeys);
            for (const [key, verdict] of Object.entries(probeVerdicts)) {
                if (verdict === 'bad') failed.add(key);
            }
            const queue = allStations.filter((station) => {
                const key = stationKey(station);
                if (mode === 'all') return true;
                if (mode === 'failed') return failed.has(key);
                return !probeVerdicts[key];
            });
            if (queue.length === 0) {
                probeRun.current += 1;
                setProbing(false);
                setTestingIds([]);
                const badInList = allStations.filter((station) =>
                    failed.has(stationKey(station)),
                ).length;
                setProbeSummary(
                    mode === 'failed'
                        ? t('radio.probe_no_failed')
                        : badInList > 0
                          ? t('radio.probe_done', { bad: badInList })
                          : t('radio.probe_clear'),
                );
                return;
            }
            const run = ++probeRun.current;
            setProbing(true);
            setProbeDone(0);
            setProbeTotal(queue.length);
            setProbeSummary('');
            const verdicts = { ...probeVerdicts };
            let finished = 0;
            let bad = 0;
            const worker = async () => {
                while (probeRun.current === run) {
                    const station = queue.shift();
                    if (!station) return;
                    const key = stationKey(station);
                    setTestingIds((current) =>
                        current.includes(key) ? current : [...current, key],
                    );
                    const ok = await probeWorldStation(station);
                    if (probeRun.current !== run) return;
                    verdicts[key] = ok ? 'ok' : 'bad';
                    if (!ok) bad += 1;
                    finished += 1;
                    setProbeDone(finished);
                    setTestingIds((current) => current.filter((id) => id !== key));
                    rememberVerdicts({ ...verdicts });
                }
            };
            void Promise.all([worker(), worker(), worker(), worker()]).then(() => {
                if (probeRun.current !== run) return;
                setTestingIds([]);
                setProbing(false);
                setProbeSummary(bad > 0 ? t('radio.probe_done', { bad }) : t('radio.probe_clear'));
            });
        },
        [allStations, failedKeys, probeVerdicts, rememberVerdicts, t],
    );

    const toggleWorldProbe = useCallback(() => {
        if (probing) {
            probeRun.current += 1;
            setProbing(false);
            setTestingIds([]);
            return;
        }
        startWorldProbe('pending');
    }, [probing, startWorldProbe]);

    const openProbeMenu = useCallback(
        (event: { preventDefault: () => void; clientX: number; clientY: number }) => {
            event.preventDefault();
            const failed = new Set(failedKeys);
            for (const [key, verdict] of Object.entries(probeVerdicts)) {
                if (verdict === 'bad') failed.add(key);
            }
            showContextMenu(
                'RadioProbeMenu',
                { x: event.clientX, y: event.clientY },
                {
                    failedDisabled: !allStations.some((station) => failed.has(stationKey(station))),
                    allDisabled: allStations.length === 0,
                    onFailed: () => startWorldProbe('failed'),
                    onAll: () => startWorldProbe('all'),
                },
            );
        },
        [allStations, failedKeys, probeVerdicts, startWorldProbe],
    );
    const probeLongPressHandlers = useLongPressContextMenu(openProbeMenu);

    const tuneStation = useCallback(async (station: IRadioBrowserMusicItem) => {
        const generation = ++tuneGenerationRef.current;
        try {
            await radioAudioPlayer.play(station);
            if (generation !== tuneGenerationRef.current) return;
        } catch {
            if (generation !== tuneGenerationRef.current) return;
        }
    }, []);

    useEffect(() => {
        if (!radioStation || String(radioStation.id).startsWith('domestic-')) return;
        const key = stationKey(radioStation);
        if (radioState === 'error') {
            setFailedKeys((current) => (current.includes(key) ? current : [...current, key]));
            setProbeVerdicts((current) => {
                if (current[key] === 'bad') return current;
                const next = { ...current, [key]: 'bad' as const };
                saveWorldProbeVerdicts(next);
                return next;
            });
            return;
        }
        if (radioState === 'playing') {
            setFailedKeys((current) =>
                current.includes(key) ? current.filter((item) => item !== key) : current,
            );
            setProbeVerdicts((current) => {
                if (current[key] === 'ok') return current;
                const next = { ...current, [key]: 'ok' as const };
                saveWorldProbeVerdicts(next);
                return next;
            });
        }
    }, [radioState, radioStation]);

    const focusStation = useCallback(
        (station: IRadioBrowserMusicItem) => {
            const key = stationKey(station);
            if (!nodeByKey.has(key)) setInjectedStation(station);
            setSelectedKey(key);
        },
        [nodeByKey],
    );

    const handlePlayClick = useCallback(() => {
        if (catalog === 'domestic') {
            if (!domesticLive) return;
            if (stationKey(domesticLive) === playingKey) radioAudioPlayer.togglePlayPause();
            else void tuneStation(domesticLive);
            return;
        }
        if (!selectedStation) return;
        const key = stationKey(selectedStation);
        if (key === playingKey) {
            radioAudioPlayer.togglePlayPause();
        } else {
            tuneStation(selectedStation);
        }
    }, [catalog, domesticLive, playingKey, selectedStation, tuneStation]);

    const stepDomestic = useCallback(
        (direction: -1 | 1) => {
            if (domesticVisible.length === 0) return;
            const currentId = domesticLive ? String(domesticLive.id).slice('domestic-'.length) : '';
            const index = domesticVisible.findIndex((channel) => channel.id === currentId);
            const next =
                domesticVisible[
                    (Math.max(index, 0) + direction + domesticVisible.length) %
                        domesticVisible.length
                ];
            if (!next) return;
            void openDomesticChannel(next).then((opened) => {
                setDomesticProgram(opened.program);
                return tuneStation(opened.station);
            });
        },
        [domesticLive, domesticVisible, tuneStation],
    );

    const showDomesticChannels = useCallback((channels: IDomesticChannel[]) => {
        setDomesticVisible(channels);
    }, []);

    const moveSelection = useCallback(
        (direction: -1 | 1, play = false) => {
            if (nodes.length === 0) return;
            const currentIndex = Math.max(
                0,
                nodes.findIndex((node) => node.key === selectedKey),
            );
            const nextNode = nodes[(currentIndex + direction + nodes.length) % nodes.length];
            setSelectedKey(nextNode.key);
            if (play) tuneStation(nextNode.station);
        },
        [nodes, selectedKey, tuneStation],
    );

    const toggleFavorite = useCallback(() => {
        if (!hudStation) return;
        if (selectedFavorite) musicSheet.removeRadioFavorite(hudStation);
        else musicSheet.addRadioFavorite(hudStation);
    }, [hudStation, selectedFavorite]);

    const chooseExternalStation = useCallback(
        (station: IRadioBrowserMusicItem) => {
            focusStation(station);
            tuneStation(station);
            setSearchOpen(false);
            setFavoritesOpen(false);
            setHistoryOpen(false);
            setSearchQuery('');
        },
        [focusStation, tuneStation],
    );

    useEffect(() => {
        const handleKeyDown = (event: globalThis.KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            if (
                target?.closest(
                    'input, textarea, select, button, a, [role="button"], [contenteditable="true"]',
                ) ||
                event.ctrlKey ||
                event.metaKey ||
                event.altKey
            ) {
                return;
            }
            if (event.key === 'Escape') {
                event.preventDefault();
                if (searchOpen) {
                    setSearchOpen(false);
                    return;
                }
                if (favoritesOpen) {
                    setFavoritesOpen(false);
                    return;
                }
                if (historyOpen) {
                    setHistoryOpen(false);
                    return;
                }
                handleExit();
                return;
            }
            if (event.key === '/') {
                event.preventDefault();
                setSearchOpen(true);
            } else if (event.key.toLowerCase() === 'f') {
                toggleFavorite();
            } else if (event.key.toLowerCase() === 'l') {
                setLocked((current) => !current);
            } else if (event.key === ' ') {
                event.preventDefault();
                radioAudioPlayer.togglePlayPause();
            } else if (event.key === 'ArrowLeft') {
                if (catalog === 'domestic') stepDomestic(-1);
                else moveSelection(-1, true);
            } else if (event.key === 'ArrowRight') {
                if (catalog === 'domestic') stepDomestic(1);
                else moveSelection(1, true);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [
        catalog,
        favoritesOpen,
        historyOpen,
        handleExit,
        moveSelection,
        searchOpen,
        stepDomestic,
        toggleFavorite,
    ]);

    const mobile = isMobileApp();

    const handleProxyContextMenu = useCallback(
        (event: { preventDefault: () => void }) => {
            event.preventDefault();
            setProxyDraft(radioProxy.customUrl);
            setProxyError(false);
            setProxyDialogOpen(true);
        },
        [radioProxy.customUrl],
    );
    const proxyLongPressHandlers = useLongPressContextMenu(handleProxyContextMenu);

    return (
        <div
            className={`p-radio-explorer${mobile ? ' p-radio-explorer--mobile' : ''}${
                catalog === 'domestic' ? ' is-domestic' : ' is-world'
            }`}
        >
            {catalog === 'domestic' ? (
                <DomesticRadioList
                    playingId={radioStation?.id}
                    onVisible={showDomesticChannels}
                    onPlay={(station, program) => {
                        setDomesticProgram(program);
                        void tuneStation(station);
                    }}
                />
            ) : (
                <section className="p-radio-explorer__domestic" aria-label={t('radio.world')}>
                    <div className="p-radio-explorer__world-filters">
                        <FilterChipRow label={t('radio.filter_country')}>
                            <button
                                type="button"
                                aria-pressed={!configCountryCode}
                                className={!configCountryCode ? 'is-active' : undefined}
                                onClick={() => setConfigCountryCode('')}
                            >
                                {t('radio.filter_all')}
                            </button>
                            {countryChoices.map((country) => {
                                const code = country.value.toUpperCase();
                                const selected = (configCountryCode || '').toUpperCase() === code;
                                return (
                                    <button
                                        type="button"
                                        key={code}
                                        aria-pressed={selected}
                                        className={selected ? 'is-active' : undefined}
                                        onClick={() => setConfigCountryCode(code)}
                                    >
                                        {formatCountryName(code, country.label)} {country.count}
                                    </button>
                                );
                            })}
                        </FilterChipRow>
                        <FilterChipRow label={t('radio.filter_tag')}>
                            <button
                                type="button"
                                aria-pressed={!activeGenreTag}
                                className={!activeGenreTag ? 'is-active' : undefined}
                                onClick={() => setActiveGenreTag('')}
                            >
                                {t('radio.filter_all')}
                            </button>
                            {configCountryCode && !countryTags ? (
                                <span className="p-radio-explorer__filter-note">
                                    {t('radio.tags_loading')}
                                </span>
                            ) : null}
                            {officialTags.map((tag) => (
                                <button
                                    type="button"
                                    key={tag.value}
                                    aria-pressed={activeGenreTag === tag.value}
                                    className={
                                        activeGenreTag === tag.value ? 'is-active' : undefined
                                    }
                                    onClick={() => setActiveGenreTag(tag.value)}
                                >
                                    {tag.label}
                                    {tag.count > 0 ? ` ${tag.count}` : ''}
                                </button>
                            ))}
                        </FilterChipRow>
                    </div>
                    {status === RequestStatus.Pending && worldStations.length === 0 ? (
                        <div className="p-radio-explorer__status">{t('radio.loading_world')}</div>
                    ) : status === RequestStatus.Error && worldStations.length === 0 ? (
                        <div className="p-radio-explorer__status is-error">
                            <AlertTriangle size={26} />
                            <span>{t('radio.load_error')}</span>
                            <button type="button" onClick={retry}>
                                {t('common.retry')}
                            </button>
                        </div>
                    ) : (
                        <div className="p-radio-explorer__domestic-list">
                            {worldStations.map((station) => {
                                const key = stationKey(station);
                                const meta = station.radioBrowser;
                                const testing = testingIds.includes(key);
                                const verdict = probeVerdicts[key];
                                const failed = failedKeys.includes(key) || verdict === 'bad';
                                const failureText =
                                    playingKey === key && playError
                                        ? t(`radio.play_error_${playError}`)
                                        : t('radio.unplayable');
                                return (
                                    <button
                                        key={key}
                                        type="button"
                                        className={`p-radio-explorer__domestic-item${
                                            playingKey === key ? ' is-playing' : ''
                                        }${selectedKey === key ? ' is-active' : ''}${
                                            testing ? ' is-testing' : ''
                                        }${verdict === 'ok' && !failed ? ' is-playable' : ''}${
                                            failed ? ' is-unplayable' : ''
                                        }`}
                                        onClick={() => {
                                            setSelectedKey(key);
                                            void tuneStation(station);
                                        }}
                                    >
                                        <span>{station.title}</span>
                                        <small>
                                            {testing
                                                ? t('radio.probing_one')
                                                : failed
                                                  ? failureText
                                                  : verdict === 'ok'
                                                    ? t('radio.playable')
                                                    : [
                                                          formatCountryName(
                                                              meta.countryCode,
                                                              meta.country,
                                                          ),
                                                          formatLanguageName(meta.language),
                                                          meta.codec,
                                                          meta.bitrate > 0
                                                              ? `${meta.bitrate} kbps`
                                                              : '',
                                                          meta.tags[0],
                                                      ]
                                                          .filter(Boolean)
                                                          .join(' · ')}
                                        </small>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                    {status !== RequestStatus.Error || page > 1 ? (
                        <StationPager
                            page={page}
                            pageSize={pageSize}
                            total={listedTotal}
                            isEnd={isEnd}
                            disabled={status === RequestStatus.Pending}
                            onPage={setPage}
                            onPageSize={(size) => {
                                setPageSize(size);
                                setPage(1);
                            }}
                        />
                    ) : null}
                </section>
            )}

            <header className="p-radio-explorer__topbar">
                <div className="p-radio-explorer__drag-region" data-tauri-drag-region />

                <div className="p-radio-explorer__top-left">
                    <button
                        className="p-radio-explorer__exit-btn"
                        type="button"
                        title={`${t('radio.exit')} (Esc)`}
                        aria-label={t('radio.exit')}
                        onClick={handleExit}
                    >
                        <ArrowLeft size={16} />
                        <span>{t('radio.exit')}</span>
                    </button>
                    <div className="p-radio-explorer__brand">
                        <div className="p-radio-explorer__brand-row">
                            <Radio size={18} />
                            <strong>{t('radio.title')}</strong>
                        </div>
                        <div className="p-radio-explorer__catalog" role="group">
                            <button
                                type="button"
                                className={catalog === 'world' ? 'is-active' : undefined}
                                onClick={() => setCatalog('world')}
                            >
                                {t('radio.world')}
                            </button>
                            <button
                                type="button"
                                className={catalog === 'domestic' ? 'is-active' : undefined}
                                onClick={() => setCatalog('domestic')}
                            >
                                {t('radio.domestic')}
                            </button>
                        </div>
                        <span className="p-radio-explorer__station-badge">
                            {catalog === 'domestic' && domesticProgram
                                ? `${t('radio.domestic_program')} · ${domesticProgram}`
                                : isEnd
                                  ? t('radio.station_count', {
                                        count: (page - 1) * pageSize + stations.length,
                                    })
                                  : listedTotal != null
                                    ? t('radio.station_count', { count: listedTotal })
                                    : t('radio.station_count_more', {
                                          count: (page - 1) * pageSize + stations.length,
                                      })}
                        </span>
                        {catalog === 'world' ? (
                            <button
                                type="button"
                                className="p-radio-explorer__probe-btn"
                                disabled={allStations.length === 0}
                                title={t('radio.probe_menu_hint')}
                                onClick={toggleWorldProbe}
                                onContextMenu={openProbeMenu}
                                {...probeLongPressHandlers}
                            >
                                {probing ? t('radio.probe_stop') : t('radio.probe')}
                            </button>
                        ) : null}
                        {catalog === 'world' && (probing || probeSummary) ? (
                            <span className="p-radio-explorer__probe-status">
                                {probing
                                    ? t('radio.probe_progress', {
                                          done: probeDone,
                                          total: probeTotal,
                                      })
                                    : probeSummary}
                            </span>
                        ) : null}
                    </div>
                </div>

                <div className="p-radio-explorer__top-right">
                    <div className="p-radio-explorer__tools">
                        <button
                            className={`p-radio-explorer__icon-btn ${radioProxy.mode === 'direct' ? '' : 'is-active'}${
                                radioProxy.mode !== 'direct' && proxyRouteBroken
                                    ? ' is-degraded'
                                    : ''
                            }`}
                            type="button"
                            title={
                                radioProxy.mode !== 'direct' && proxyRouteBroken
                                    ? t('radio.proxy_bypassed')
                                    : radioProxy.mode === 'direct'
                                      ? t('radio.proxy_direct')
                                      : radioProxy.mode === 'custom'
                                        ? t('radio.proxy_custom')
                                        : t('radio.proxy_system')
                            }
                            aria-label={
                                radioProxy.mode !== 'direct' && proxyRouteBroken
                                    ? t('radio.proxy_bypassed')
                                    : radioProxy.mode === 'direct'
                                      ? t('radio.proxy_direct')
                                      : radioProxy.mode === 'custom'
                                        ? t('radio.proxy_custom')
                                        : t('radio.proxy_system')
                            }
                            aria-pressed={radioProxy.mode !== 'direct'}
                            onClick={() => {
                                setRadioProxyMode(
                                    radioProxy.mode === 'direct' ? 'system' : 'direct',
                                );
                            }}
                            onContextMenu={handleProxyContextMenu}
                            {...proxyLongPressHandlers}
                        >
                            <Waypoints size={16} />
                        </button>
                        <button
                            className={`p-radio-explorer__icon-btn ${searchOpen ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.search_station')}
                            aria-label={t('radio.search_station')}
                            aria-expanded={searchOpen}
                            onClick={() => {
                                setSearchOpen((current) => !current);
                                setFavoritesOpen(false);
                                setHistoryOpen(false);
                                setRadioRecordingsOpen(false);
                            }}
                        >
                            <Search size={16} />
                        </button>
                        <button
                            className={`p-radio-explorer__saved-btn ${historyOpen ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.history')}
                            aria-expanded={historyOpen}
                            onClick={() => {
                                setHistoryOpen((current) => !current);
                                setFavoritesOpen(false);
                                setSearchOpen(false);
                                setRadioRecordingsOpen(false);
                            }}
                        >
                            <History size={15} />
                            {t('radio.history')} {historyList.length}
                        </button>
                        <button
                            className={`p-radio-explorer__saved-btn ${favoritesOpen ? 'is-active' : ''}`}
                            type="button"
                            title={t('radio.favorites')}
                            aria-expanded={favoritesOpen}
                            onClick={() => {
                                setFavoritesOpen((current) => !current);
                                setHistoryOpen(false);
                                setSearchOpen(false);
                                setRadioRecordingsOpen(false);
                            }}
                        >
                            <Bookmark size={15} />
                            {t('radio.favorites')} {favorites.length}
                        </button>
                        <button
                            className="p-radio-explorer__icon-btn p-radio-explorer__icon-btn--fullscreen"
                            type="button"
                            title={
                                isFullscreen ? t('radio.exit_fullscreen') : t('radio.fullscreen')
                            }
                            aria-label={
                                isFullscreen ? t('radio.exit_fullscreen') : t('radio.fullscreen')
                            }
                            onClick={toggleFullscreen}
                        >
                            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                        </button>
                    </div>

                    <div className="p-radio-explorer__win-controls">
                        <button
                            className="p-radio-explorer__win-btn"
                            type="button"
                            title={t('app.minimize')}
                            aria-label={t('app.minimize')}
                            onClick={handleMinimize}
                        >
                            <Minus size={14} strokeWidth={1.5} />
                        </button>
                        <button
                            className="p-radio-explorer__win-btn"
                            type="button"
                            title={t('app.maximize')}
                            aria-label={t('app.maximize')}
                            onClick={handleMaximize}
                        >
                            <Square size={10} strokeWidth={1.5} />
                        </button>
                        <button
                            className="p-radio-explorer__win-btn p-radio-explorer__win-btn--close"
                            type="button"
                            title={t('common.close')}
                            aria-label={t('common.close')}
                            onClick={handleClose}
                        >
                            <X size={14} strokeWidth={1.5} />
                        </button>
                    </div>
                </div>
            </header>

            {searchOpen && (
                <section
                    className="p-radio-explorer__search-panel"
                    aria-label={t('radio.search_station')}
                >
                    <Search size={16} />
                    <input
                        autoFocus
                        value={searchQuery}
                        placeholder={t('radio.search_placeholder')}
                        onChange={(event) => setSearchQuery(event.target.value)}
                        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                            if (event.key === 'Escape') setSearchOpen(false);
                            if (event.key === 'Enter' && searchResults[0]) {
                                chooseExternalStation(searchResults[0]);
                            }
                        }}
                    />
                    <button
                        type="button"
                        onClick={() => setSearchOpen(false)}
                        aria-label={t('common.close')}
                    >
                        <X size={15} />
                    </button>
                    {searchQuery.trim() && (
                        <div className="p-radio-explorer__search-results">
                            {searchStatus === RequestStatus.Pending && (
                                <span>{t('common.loading')}…</span>
                            )}
                            {searchStatus === RequestStatus.Error && (
                                <span>{t('status.load_error')}</span>
                            )}
                            {searchResults.map((station) => (
                                <button
                                    type="button"
                                    key={stationKey(station)}
                                    onClick={() => chooseExternalStation(station)}
                                >
                                    <strong>{station.title}</strong>
                                    <span>
                                        {[
                                            formatCountryName(
                                                station.radioBrowser.countryCode,
                                                station.radioBrowser.country,
                                            ),
                                            formatLanguageName(station.radioBrowser.language),
                                            station.album,
                                        ]
                                            .filter(Boolean)
                                            .join(' · ')}
                                    </span>
                                </button>
                            ))}
                        </div>
                    )}
                </section>
            )}

            {historyOpen && (
                <aside
                    className="p-radio-explorer__favorites p-radio-explorer__history-drawer"
                    aria-label={t('radio.history')}
                >
                    <header>
                        <div>
                            <History size={16} />
                            <strong>{t('radio.history')}</strong>
                        </div>
                        <div className="p-radio-explorer__drawer-header-actions">
                            {historyList.length > 0 && (
                                <button
                                    type="button"
                                    onClick={() => clearRadioHistory()}
                                    title={t('radio.clear_history')}
                                    aria-label={t('radio.clear_history')}
                                    className="p-radio-explorer__clear-btn"
                                >
                                    <Trash2 size={14} />
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => setHistoryOpen(false)}
                                aria-label={t('common.close')}
                            >
                                <X size={15} />
                            </button>
                        </div>
                    </header>
                    {historyList.length === 0 ? (
                        <p>{t('radio.history_empty')}</p>
                    ) : (
                        <div className="p-radio-explorer__favorite-list">
                            {historyList.map((station) => (
                                <div key={stationKey(station)}>
                                    <button
                                        type="button"
                                        onClick={() => chooseExternalStation(station)}
                                    >
                                        <strong>{station.title}</strong>
                                        <span>{station.artist}</span>
                                    </button>
                                    <button
                                        type="button"
                                        aria-label={t('radio.remove_history')}
                                        title={t('radio.remove_history')}
                                        onClick={() => removeFromRadioHistory(station)}
                                    >
                                        <X size={13} />
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}
                </aside>
            )}

            <RadioRecordingsPanel />

            {favoritesOpen && (
                <aside className="p-radio-explorer__favorites" aria-label={t('radio.favorites')}>
                    <header>
                        <div>
                            <Bookmark size={16} />
                            <strong>{t('radio.favorites')}</strong>
                        </div>
                        <button
                            type="button"
                            onClick={() => setFavoritesOpen(false)}
                            aria-label={t('common.close')}
                        >
                            <X size={15} />
                        </button>
                    </header>
                    {favorites.length === 0 ? (
                        <p>{t('radio.favorites_empty')}</p>
                    ) : (
                        <div className="p-radio-explorer__favorite-list">
                            {favorites.map((station) => (
                                <div key={stationKey(station)}>
                                    <button
                                        type="button"
                                        onClick={() => chooseExternalStation(station)}
                                    >
                                        <strong>{station.title}</strong>
                                        <span>{station.artist}</span>
                                    </button>
                                    <button
                                        type="button"
                                        aria-label={t('radio.remove_favorite')}
                                        onClick={() => musicSheet.removeRadioFavorite(station)}
                                    >
                                        <X size={13} />
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}
                </aside>
            )}

            {hudStation && (
                <section className="p-radio-explorer__station-hud" aria-live="polite">
                    <div className="p-radio-explorer__station-state">
                        {playingKey === stationKey(hudStation) && radioState === 'error' ? (
                            <span className="p-radio-explorer__error-badge">
                                {t('radio.play_failed')}
                                {playError ? ` · ${t(`radio.play_error_${playError}`)}` : ''}
                            </span>
                        ) : playingKey === stationKey(hudStation) &&
                          (radioState === 'playing' || radioState === 'buffering') ? (
                            <span className="p-radio-explorer__live-badge">
                                <span className="p-radio-explorer__live-pulse" />
                                {radioState === 'buffering'
                                    ? playError
                                        ? t('radio.play_retrying', {
                                              reason: t(`radio.play_error_${playError}`),
                                          })
                                        : t('radio.tuning_buffering')
                                    : t('radio.now_playing')}
                            </span>
                        ) : (
                            <span className="p-radio-explorer__select-badge">
                                {t('radio.selected_station')}
                            </span>
                        )}
                    </div>
                    <h1 title={hudStation.title}>{hudStation.title}</h1>
                    <p className="p-radio-explorer__station-sub">
                        {catalog === 'domestic'
                            ? [hudStation.artist, domesticProgram].filter(Boolean).join(' · ')
                            : [
                                  formatCountryName(
                                      hudStation.radioBrowser.countryCode,
                                      hudStation.radioBrowser.country,
                                  ),
                                  formatLanguageName(hudStation.radioBrowser.language),
                              ]
                                  .filter(Boolean)
                                  .join(' · ') || t('radio.title')}
                    </p>
                    <div className="p-radio-explorer__metadata">
                        <span>
                            {catalog === 'domestic'
                                ? t('radio.domestic')
                                : hudStation.radioBrowser.tags[0] || t('radio.world')}
                        </span>
                        {hudStation.radioBrowser.codec && (
                            <span>{hudStation.radioBrowser.codec}</span>
                        )}
                        {hudStation.radioBrowser.bitrate > 0 && (
                            <span>{hudStation.radioBrowser.bitrate} kbps</span>
                        )}
                    </div>
                    <div className="p-radio-explorer__controls">
                        <button
                            type="button"
                            onClick={() =>
                                catalog === 'domestic' ? stepDomestic(-1) : moveSelection(-1, true)
                            }
                            aria-label={t('playback.previous')}
                            title={t('playback.previous')}
                        >
                            <SkipBack size={16} />
                        </button>
                        <button
                            type="button"
                            className="p-radio-explorer__play-btn"
                            onClick={handlePlayClick}
                            aria-label={
                                isPlaying && playingKey === stationKey(hudStation)
                                    ? t('playback.pause')
                                    : t('playback.play')
                            }
                            title={
                                isPlaying && playingKey === stationKey(hudStation)
                                    ? t('playback.pause')
                                    : t('playback.play')
                            }
                        >
                            {isPlaying && hudStation && playingKey === stationKey(hudStation) ? (
                                <Pause size={20} fill="currentColor" />
                            ) : (
                                <Play size={20} fill="currentColor" />
                            )}
                        </button>
                        <button
                            type="button"
                            onClick={() =>
                                catalog === 'domestic' ? stepDomestic(1) : moveSelection(1, true)
                            }
                            aria-label={t('playback.next')}
                            title={t('playback.next')}
                        >
                            <SkipForward size={16} />
                        </button>
                        <button
                            type="button"
                            className={selectedFavorite ? 'is-active' : undefined}
                            onClick={toggleFavorite}
                            aria-pressed={selectedFavorite}
                            aria-label={
                                selectedFavorite
                                    ? t('radio.remove_favorite')
                                    : t('radio.add_favorite')
                            }
                            title={
                                selectedFavorite
                                    ? t('radio.remove_favorite')
                                    : t('radio.add_favorite')
                            }
                        >
                            <Bookmark size={16} fill={selectedFavorite ? 'currentColor' : 'none'} />
                        </button>
                        <button
                            type="button"
                            className={locked ? 'is-active' : undefined}
                            onClick={() => setLocked((current) => !current)}
                            aria-pressed={locked}
                            aria-label={
                                locked ? t('radio.unlock_station') : t('radio.lock_station')
                            }
                            title={locked ? t('radio.unlock_station') : t('radio.lock_station')}
                        >
                            {locked ? <Lock size={16} /> : <Unlock size={16} />}
                        </button>
                        <RadioRecordControls />
                        <div className="p-radio-explorer__volume-ctrl">
                            <button
                                type="button"
                                onClick={toggleMute}
                                aria-label={
                                    volume === 0 ? t('playback.unmute') : t('playback.mute')
                                }
                                title={volume === 0 ? t('playback.unmute') : t('playback.mute')}
                            >
                                <VolumeIcon size={16} />
                            </button>
                            <input
                                type="range"
                                min="0"
                                max="1"
                                step="0.01"
                                value={volume}
                                onChange={(e) => radioAudioPlayer.setVolume(Number(e.target.value))}
                                className="p-radio-explorer__volume-slider"
                                aria-label={t('playback.volume')}
                                title={`${Math.round(volume * 100)}%`}
                            />
                        </div>
                    </div>
                </section>
            )}

            {catalog === 'world' ? (
                <div className="p-radio-explorer__attribution">
                    {t('radio.attribution_prefix')}{' '}
                    <A href={RADIO_BROWSER_WEBSITE}>Radio Browser</A>
                </div>
            ) : null}
            {proxyDialogOpen ? (
                <div
                    className="p-radio-explorer__proxy-mask"
                    onMouseDown={() => setProxyDialogOpen(false)}
                >
                    <form
                        className="p-radio-explorer__proxy-dialog"
                        onMouseDown={(event) => event.stopPropagation()}
                        onSubmit={(event) => {
                            event.preventDefault();
                            const applied = applyCustomRadioProxy(proxyDraft);
                            setProxyError(!applied);
                            if (applied) setProxyDialogOpen(false);
                        }}
                    >
                        <strong>{t('radio.proxy_dialog_title')}</strong>
                        <p>{t('radio.proxy_dialog_hint')}</p>
                        <input
                            value={proxyDraft}
                            autoFocus
                            spellCheck={false}
                            placeholder="127.0.0.1:7890"
                            aria-invalid={proxyError}
                            onChange={(event) => {
                                setProxyDraft(event.target.value);
                                setProxyError(false);
                            }}
                        />
                        {proxyError ? <small>{t('radio.proxy_invalid')}</small> : null}
                        <div className="p-radio-explorer__proxy-actions">
                            <button
                                type="button"
                                onClick={() => {
                                    setRadioProxyMode('system');
                                    setProxyDialogOpen(false);
                                }}
                            >
                                {t('radio.proxy_use_system')}
                            </button>
                            <button type="submit">{t('radio.proxy_apply')}</button>
                        </div>
                    </form>
                </div>
            ) : null}
        </div>
    );
}
