import { tauriInvoke } from '@infra/tauriBridge/ipc';
import { getRadioProxySpec } from './proxy';
import {
    RADIO_BROWSER_PLATFORM,
    type IRadioBrowserMusicItem,
    isSafeRadioRemoteUrl,
} from '@common/radioBrowser';

const DISCOVERY_BASE = 'https://all.api.radio-browser.info';
const FALLBACK_SERVERS = [
    'https://de1.api.radio-browser.info',
    'https://fi1.api.radio-browser.info',
];
const CACHE_KEY = 'radioBrowser.lastServer';
const CACHE_TTL = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT = 15_000;
const MAX_SERVER_ATTEMPTS = 4;
const CATALOG_STORAGE_KEY = 'radio-browser-catalog:v2';
const FACETS_STORAGE_KEY = 'radio-browser-facets:v2';
const FILTERED_STORAGE_KEY = 'radio-browser-filtered:v2';
const CHANGE_PAGE_SIZE = 300;
const MAX_CHANGE_PAGES = 6;
const MAX_FILTERED_SNAPSHOTS = 3;
const MAX_EXPLORE_STATIONS = 1200;

interface IHttpResponse {
    statusCode: number;
    body: string;
}

interface ICachedServer {
    baseUrl: string;
    expiresAt: number;
}

interface IRadioBrowserServer {
    name?: unknown;
}

interface IRadioBrowserStation {
    changeuuid?: unknown;
    stationuuid?: unknown;
    name?: unknown;
    lastchangetime?: unknown;
    lastchangetime_iso8601?: unknown;
    url?: unknown;
    url_resolved?: unknown;
    homepage?: unknown;
    favicon?: unknown;
    tags?: unknown;
    country?: unknown;
    countrycode?: unknown;
    language?: unknown;
    codec?: unknown;
    bitrate?: unknown;
    hls?: unknown;
    lastcheckok?: unknown;
    geo_lat?: unknown;
    geo_long?: unknown;
    clickcount?: unknown;
    clicktrend?: unknown;
    votes?: unknown;
}

interface IRadioBrowserFacetRecord {
    name?: unknown;
    iso_3166_1?: unknown;
    stationcount?: unknown;
}

export interface IRadioStationFilters {
    query?: string;
    countryCode?: string;
    language?: string;
    tag?: string;
    bitrateMin?: number;
    bitrateMax?: number;
}

export interface IRadioStationSearchResult {
    data: IRadioBrowserMusicItem[];
    isEnd: boolean;
    nextOffset: number;
}

export interface IRadioFacetOption {
    value: string;
    label: string;
    count: number;
}

export interface IRadioBrowserFacets {
    countries: IRadioFacetOption[];
    languages: IRadioFacetOption[];
    tags: IRadioFacetOption[];
    partial?: boolean;
}

export interface IRadioExploreResult {
    data: IRadioBrowserMusicItem[];
    fetchedAt: number;
}

interface ICatalogStore {
    stations: IRadioBrowserMusicItem[];
    lastChangeUuid: string;
    updatedAt: number;
}

interface IFilteredSnapshot {
    key: string;
    stations: IRadioBrowserMusicItem[];
    updatedAt: number;
}

class RadioBrowserRequestError extends Error {
    constructor(
        message: string,
        readonly statusCode?: number,
    ) {
        super(message);
    }
}

let preferredBaseUrl = '';
let discoveryPromise: Promise<string[]> | null = null;
let facetsPromise: Promise<IRadioBrowserFacets> | null = null;
let catalogMemory: ICatalogStore | null | undefined;
let facetsMemory: IRadioBrowserFacets | null | undefined;
let filteredMemory: IFilteredSnapshot[] | undefined;

function normalizeText(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function normalizeCount(value: unknown): number {
    const count = Number(value);
    return Number.isFinite(count) && count > 0 ? count : 0;
}

function normalizeNumber(value: unknown, fallback = 0): number {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function normalizeCoordinate(value: unknown, min: number, max: number): number | undefined {
    if (value === null || value === undefined || value === '') return undefined;
    const number = Number(value);
    return Number.isFinite(number) && number >= min && number <= max ? number : undefined;
}

function normalizeApiBase(value: unknown): string | null {
    const name = normalizeText(value);
    if (!name) return null;

    try {
        const url = new URL(name.includes('://') ? name : `https://${name}`);
        const hostname = url.hostname.toLowerCase();
        if (url.protocol !== 'https:') return null;
        if (
            hostname !== 'api.radio-browser.info' &&
            !hostname.endsWith('.api.radio-browser.info')
        ) {
            return null;
        }
        return `https://${hostname}`;
    } catch {
        return null;
    }
}

function getCachedServer(): string | null {
    try {
        const raw = localStorage.getItem(CACHE_KEY);
        if (!raw) return null;
        const cached = JSON.parse(raw) as Partial<ICachedServer>;
        const baseUrl = normalizeApiBase(cached.baseUrl);
        if (!baseUrl || typeof cached.expiresAt !== 'number' || cached.expiresAt <= Date.now()) {
            localStorage.removeItem(CACHE_KEY);
            return null;
        }
        return baseUrl;
    } catch {
        localStorage.removeItem(CACHE_KEY);
        return null;
    }
}

function rememberServer(baseUrl: string): void {
    preferredBaseUrl = baseUrl;
    try {
        localStorage.setItem(
            CACHE_KEY,
            JSON.stringify({ baseUrl, expiresAt: Date.now() + CACHE_TTL } satisfies ICachedServer),
        );
    } catch {
        // localStorage 不可用时仅保留内存缓存。
    }
}

function forgetServer(baseUrl: string): void {
    if (preferredBaseUrl === baseUrl) preferredBaseUrl = '';
    try {
        const cached = getCachedServer();
        if (cached === baseUrl) localStorage.removeItem(CACHE_KEY);
    } catch {
        // ignore
    }
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<T>((_, reject) => {
                timer = setTimeout(
                    () => reject(new RadioBrowserRequestError('Radio Browser request timed out')),
                    REQUEST_TIMEOUT,
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function requestFromBase<T>(baseUrl: string, path: string): Promise<T> {
    const version = normalizeText((globalThis as any).globalContext?.appVersion) || 'unknown';
    const url = `${baseUrl}${path}`;
    let response: IHttpResponse;

    try {
        response = await withTimeout(
            tauriInvoke<IHttpResponse>('http_request', {
                url,
                options: {
                    method: 'GET',
                    timeoutMs: 12_000,
                    proxy: getRadioProxySpec(),
                    headers: {
                        Accept: 'application/json',
                        'User-Agent': `AnhePlayer/${version} (+https://github.com/raclen/AnhePlayer)`,
                    },
                },
            }),
        );
        if (
            !response ||
            typeof response.statusCode !== 'number' ||
            typeof response.body !== 'string'
        ) {
            throw new RadioBrowserRequestError('Invalid Radio Browser response');
        }
    } catch (error) {
        // 直连和自定义代理不能再交给 WebView，否则会重新走系统代理。
        if (getRadioProxySpec() !== 'system') throw error;
        response = await withTimeout(
            fetch(url, { headers: { Accept: 'application/json' } }).then(async (result) => ({
                statusCode: result.status,
                body: await result.text(),
            })),
        );
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new RadioBrowserRequestError(
            `Radio Browser returned ${response.statusCode}`,
            response.statusCode,
        );
    }

    try {
        return JSON.parse(response.body) as T;
    } catch {
        throw new RadioBrowserRequestError('Radio Browser returned invalid JSON');
    }
}

async function discoverServers(): Promise<string[]> {
    if (!discoveryPromise) {
        discoveryPromise = requestFromBase<IRadioBrowserServer[]>(DISCOVERY_BASE, '/json/servers')
            .then((servers) => {
                if (!Array.isArray(servers)) return [];
                return Array.from(
                    new Set(
                        servers
                            .map((server) => normalizeApiBase(server?.name))
                            .filter((server): server is string => !!server),
                    ),
                );
            })
            .catch((): string[] => []);
    }
    return discoveryPromise;
}

async function getServerCandidates(): Promise<string[]> {
    const cachedCandidates = [preferredBaseUrl, getCachedServer()].filter(Boolean) as string[];
    if (cachedCandidates.length > 0) {
        return Array.from(new Set([...cachedCandidates, ...FALLBACK_SERVERS, DISCOVERY_BASE]));
    }

    const discovered = await discoverServers();
    return Array.from(new Set([...discovered, ...FALLBACK_SERVERS, DISCOVERY_BASE]));
}

async function requestJson<T>(path: string): Promise<T> {
    const candidates = await getServerCandidates();
    let lastError: unknown = new RadioBrowserRequestError('No Radio Browser server available');

    for (const baseUrl of candidates.slice(0, MAX_SERVER_ATTEMPTS)) {
        try {
            const result = await requestFromBase<T>(baseUrl, path);
            rememberServer(baseUrl);
            return result;
        } catch (error) {
            lastError = error;
            forgetServer(baseUrl);
            if (
                error instanceof RadioBrowserRequestError &&
                error.statusCode != null &&
                error.statusCode >= 400 &&
                error.statusCode < 500 &&
                error.statusCode !== 429
            ) {
                throw error;
            }
        }
    }

    throw lastError;
}

function mapStation(station: IRadioBrowserStation): IRadioBrowserMusicItem | null {
    if (Number(station.lastcheckok) !== 1) return null;

    const id = normalizeText(station.stationuuid);
    const title = normalizeText(station.name).slice(0, 160);
    const url = normalizeText(station.url_resolved) || normalizeText(station.url);
    if (!id || !title || !isSafeRadioRemoteUrl(url)) return null;

    const country = normalizeText(station.country);
    const countryCode = normalizeText(station.countrycode).toUpperCase();
    const language = normalizeText(station.language);
    const codec = normalizeText(station.codec).toUpperCase();
    const bitrate = normalizeCount(station.bitrate);
    const favicon = normalizeText(station.favicon);
    const homepage = normalizeText(station.homepage);
    const geoLat = normalizeCoordinate(station.geo_lat, -90, 90);
    const geoLong = normalizeCoordinate(station.geo_long, -180, 180);
    const tags = normalizeText(station.tags)
        .split(',')
        .map((tag) => tag.trim().slice(0, 64))
        .filter(Boolean)
        .slice(0, 24);

    const artist = [country, language].filter(Boolean).join(' · ');
    const album = [codec, bitrate > 0 ? `${bitrate} kbps` : ''].filter(Boolean).join(' · ');

    return {
        platform: RADIO_BROWSER_PLATFORM,
        id,
        title,
        artist,
        album,
        artwork: isSafeRadioRemoteUrl(favicon) ? favicon : undefined,
        url,
        radioBrowser: {
            country,
            countryCode,
            language,
            tags,
            codec,
            bitrate,
            isHls: Number(station.hls) === 1,
            homepage: isSafeRadioRemoteUrl(homepage) ? homepage : undefined,
            geoLat,
            geoLong,
            clickCount: normalizeCount(station.clickcount),
            clickTrend: normalizeNumber(station.clicktrend),
            votes: normalizeCount(station.votes),
        },
    };
}

function mapFacets(
    rows: IRadioBrowserFacetRecord[],
    valueKey: 'name' | 'iso_3166_1',
): IRadioFacetOption[] {
    if (!Array.isArray(rows)) return [];

    return rows
        .map((row) => {
            const value = normalizeText(row[valueKey]);
            const name = normalizeText(row.name);
            return { value, label: name || value, count: normalizeCount(row.stationcount) };
        })
        .filter((item) => item.value && item.label && item.count > 0)
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function buildPath(pathname: string, params: Record<string, string | number | undefined>): string {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === '') continue;
        searchParams.set(key, String(value));
    }
    return `${pathname}?${searchParams.toString()}`;
}

function buildStationSearchPath(
    filters: IRadioStationFilters,
    extra: Record<string, string | number | undefined>,
): string {
    return buildPath('/json/stations/search', {
        hidebroken: 'true',
        name: filters.query?.trim().slice(0, 120),
        countrycode: filters.countryCode,
        language: filters.language,
        tag: filters.tag,
        bitrateMin: filters.bitrateMin,
        bitrateMax: filters.bitrateMax,
        ...extra,
    });
}

function hasServerFilters(filters: IRadioStationFilters): boolean {
    return Boolean(
        filters.query?.trim() ||
        filters.countryCode ||
        filters.language ||
        filters.tag ||
        filters.bitrateMin != null ||
        filters.bitrateMax != null,
    );
}

function filterSnapshotKey(filters: IRadioStationFilters, limit: number): string {
    return JSON.stringify({
        query: filters.query?.trim().toLowerCase() ?? '',
        countryCode: filters.countryCode ?? '',
        language: filters.language ?? '',
        tag: filters.tag ?? '',
        bitrateMin: filters.bitrateMin ?? null,
        bitrateMax: filters.bitrateMax ?? null,
        limit,
    });
}

function isStoredStation(value: unknown): value is IRadioBrowserMusicItem {
    if (!value || typeof value !== 'object') return false;
    const station = value as Partial<IRadioBrowserMusicItem>;
    return (
        station.platform === RADIO_BROWSER_PLATFORM &&
        typeof station.id === 'string' &&
        typeof station.title === 'string' &&
        typeof station.url === 'string' &&
        !!station.radioBrowser &&
        typeof station.radioBrowser === 'object'
    );
}

function readJsonStorage<T>(key: string): T | null {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        return JSON.parse(raw) as T;
    } catch {
        return null;
    }
}

function writeJsonStorage(key: string, value: unknown): void {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // 配额不足时保留内存里的这份。
    }
}

function readCatalog(): ICatalogStore | null {
    if (catalogMemory !== undefined) return catalogMemory;
    const parsed = readJsonStorage<Partial<ICatalogStore>>(CATALOG_STORAGE_KEY);
    const stations = Array.isArray(parsed?.stations) ? parsed.stations.filter(isStoredStation) : [];
    catalogMemory =
        stations.length > 0
            ? {
                  stations,
                  lastChangeUuid: normalizeText(parsed?.lastChangeUuid),
                  updatedAt: typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : 0,
              }
            : null;
    return catalogMemory;
}

function writeCatalog(catalog: ICatalogStore): void {
    catalogMemory = catalog;
    writeJsonStorage(CATALOG_STORAGE_KEY, catalog);
}

function readFilteredSnapshots(): IFilteredSnapshot[] {
    if (filteredMemory) return filteredMemory;
    const parsed = readJsonStorage<{ entries?: unknown }>(FILTERED_STORAGE_KEY);
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    filteredMemory = entries
        .map((entry) => {
            if (!entry || typeof entry !== 'object') return null;
            const snapshot = entry as Partial<IFilteredSnapshot>;
            const stations = Array.isArray(snapshot.stations)
                ? snapshot.stations.filter(isStoredStation)
                : [];
            if (!snapshot.key || stations.length === 0) return null;
            return {
                key: snapshot.key,
                stations,
                updatedAt: typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : 0,
            };
        })
        .filter((entry): entry is IFilteredSnapshot => !!entry);
    return filteredMemory;
}

function writeFilteredSnapshot(key: string, stations: IRadioBrowserMusicItem[]): void {
    const next: IFilteredSnapshot = { key, stations, updatedAt: Date.now() };
    const entries = [next, ...readFilteredSnapshots().filter((entry) => entry.key !== key)].slice(
        0,
        MAX_FILTERED_SNAPSHOTS,
    );
    filteredMemory = entries;
    writeJsonStorage(FILTERED_STORAGE_KEY, { entries });
}

function stationMatchesFilters(
    station: IRadioBrowserMusicItem,
    filters: IRadioStationFilters,
): boolean {
    const meta = station.radioBrowser;
    if (filters.countryCode && meta.countryCode !== filters.countryCode.toUpperCase()) return false;
    if (filters.language && meta.language.toLowerCase() !== filters.language.toLowerCase()) {
        return false;
    }
    if (filters.tag) {
        const tag = filters.tag.toLowerCase();
        if (!meta.tags.some((item) => item.toLowerCase() === tag)) return false;
    }
    if (filters.bitrateMin != null && meta.bitrate < filters.bitrateMin) return false;
    if (filters.bitrateMax != null && meta.bitrate > filters.bitrateMax) return false;
    const query = filters.query?.trim().toLowerCase();
    if (query) {
        const haystack = `${station.title} ${station.artist}`.toLowerCase();
        if (!haystack.includes(query)) return false;
    }
    return true;
}

function isStaleCursor(error: unknown): boolean {
    return (
        error instanceof RadioBrowserRequestError &&
        error.statusCode != null &&
        error.statusCode >= 400 &&
        error.statusCode < 500 &&
        error.statusCode !== 429
    );
}

function newestChangeUuid(rows: IRadioBrowserStation[]): string {
    let bestTime = '';
    let bestId = '';
    for (const row of rows) {
        const id = normalizeText(row.changeuuid);
        const time = normalizeText(row.lastchangetime_iso8601) || normalizeText(row.lastchangetime);
        if (!id) continue;
        if (time >= bestTime) {
            bestTime = time;
            bestId = id;
        }
    }
    return bestId;
}

async function fetchLatestChangeUuid(): Promise<string> {
    const payload = await requestJson<IRadioBrowserStation[] | IRadioBrowserStation>(
        buildPath('/json/stations/lastchange', { limit: 1 }),
    );
    if (Array.isArray(payload)) return normalizeText(payload[0]?.changeuuid);
    return normalizeText(payload?.changeuuid);
}

function weakestStation(
    stations: Map<string, IRadioBrowserMusicItem>,
): IRadioBrowserMusicItem | null {
    let weakest: IRadioBrowserMusicItem | null = null;
    for (const station of stations.values()) {
        if (!weakest || station.radioBrowser.clickCount < weakest.radioBrowser.clickCount) {
            weakest = station;
        }
    }
    return weakest;
}

function filtersFromSnapshotKey(
    key: string,
): { filters: IRadioStationFilters; limit: number } | null {
    try {
        const parsed = JSON.parse(key) as {
            query?: string;
            countryCode?: string;
            language?: string;
            tag?: string;
            bitrateMin?: number | null;
            bitrateMax?: number | null;
            limit?: number;
        };
        return {
            filters: {
                query: parsed.query || undefined,
                countryCode: parsed.countryCode || undefined,
                language: parsed.language || undefined,
                tag: parsed.tag || undefined,
                bitrateMin: parsed.bitrateMin ?? undefined,
                bitrateMax: parsed.bitrateMax ?? undefined,
            },
            limit: typeof parsed.limit === 'number' ? parsed.limit : MAX_EXPLORE_STATIONS,
        };
    } catch {
        return null;
    }
}

function applyChangeToSnapshots(id: string, mapped: IRadioBrowserMusicItem | null): boolean {
    const snapshots = readFilteredSnapshots();
    let changed = false;
    for (const snapshot of snapshots) {
        const spec = filtersFromSnapshotKey(snapshot.key);
        const index = snapshot.stations.findIndex((station) => station.id === id);
        if (!mapped) {
            if (index < 0) continue;
            snapshot.stations.splice(index, 1);
            snapshot.updatedAt = Date.now();
            changed = true;
            continue;
        }
        if (index >= 0) {
            snapshot.stations[index] = mapped;
            snapshot.updatedAt = Date.now();
            changed = true;
            continue;
        }
        if (!spec || !stationMatchesFilters(mapped, spec.filters)) continue;
        if (snapshot.stations.length >= spec.limit) {
            let weakestIndex = 0;
            for (let i = 1; i < snapshot.stations.length; i++) {
                if (
                    snapshot.stations[i].radioBrowser.clickCount <
                    snapshot.stations[weakestIndex].radioBrowser.clickCount
                ) {
                    weakestIndex = i;
                }
            }
            const weakest = snapshot.stations[weakestIndex];
            if (!weakest || mapped.radioBrowser.clickCount <= weakest.radioBrowser.clickCount) {
                continue;
            }
            snapshot.stations.splice(weakestIndex, 1);
        }
        snapshot.stations.push(mapped);
        snapshot.updatedAt = Date.now();
        changed = true;
    }
    return changed;
}

async function pullCatalogChanges(existing: ICatalogStore): Promise<ICatalogStore> {
    const stations = new Map(existing.stations.map((station) => [station.id, station]));
    let cursor = existing.lastChangeUuid;
    let pages = 0;
    let snapshotsChanged = false;

    while (cursor && pages < MAX_CHANGE_PAGES) {
        const rows = await requestJson<IRadioBrowserStation[]>(
            buildPath('/json/stations/changed', {
                lastchangeuuid: cursor,
                limit: CHANGE_PAGE_SIZE,
                hidebroken: 'false',
            }),
        );
        if (!Array.isArray(rows) || rows.length === 0) break;

        let newest = '';
        for (const row of rows) {
            const changeId = normalizeText(row.changeuuid);
            if (changeId) newest = changeId;
            const id = normalizeText(row.stationuuid);
            if (!id) continue;
            const mapped = mapStation(row);
            if (applyChangeToSnapshots(id, mapped)) snapshotsChanged = true;
            if (!mapped) {
                stations.delete(id);
                continue;
            }
            if (stations.has(id)) {
                stations.set(id, mapped);
                continue;
            }
            if (stations.size < MAX_EXPLORE_STATIONS) {
                stations.set(id, mapped);
                continue;
            }
            const weakest = weakestStation(stations);
            if (weakest && mapped.radioBrowser.clickCount > weakest.radioBrowser.clickCount) {
                stations.delete(weakest.id);
                stations.set(id, mapped);
            }
        }

        pages++;
        if (!newest || newest === cursor) break;
        cursor = newest;
        if (rows.length < CHANGE_PAGE_SIZE) break;
    }

    if (snapshotsChanged) {
        writeJsonStorage(FILTERED_STORAGE_KEY, { entries: readFilteredSnapshots() });
    }

    return {
        stations: [...stations.values()],
        lastChangeUuid: cursor,
        updatedAt: Date.now(),
    };
}

async function fetchExploreMix(
    filters: IRadioStationFilters,
    limit: number,
): Promise<{ stations: IRadioBrowserMusicItem[]; cursor: string }> {
    let rows: IRadioBrowserStation[];
    try {
        rows = await requestJson<IRadioBrowserStation[]>(
            buildStationSearchPath(filters, {
                order: 'votes',
                reverse: 'true',
                limit,
            }),
        );
    } catch (error) {
        if (isStaleCursor(error)) throw error;
        rows = await requestJson<IRadioBrowserStation[]>(
            buildStationSearchPath(filters, {
                order: 'clickcount',
                reverse: 'true',
                limit,
            }),
        );
    }
    if (!Array.isArray(rows)) {
        throw new RadioBrowserRequestError('Unable to load Radio Browser explorer');
    }
    return {
        stations: rows.map(mapStation).filter((item): item is IRadioBrowserMusicItem => !!item),
        cursor: newestChangeUuid(rows),
    };
}

function clampExploreLimit(requestedLimit: number): number {
    return Math.max(40, Math.min(MAX_EXPLORE_STATIONS, Math.round(requestedLimit)));
}

async function fetchFullCatalog(): Promise<ICatalogStore> {
    const loaded = await fetchExploreMix({}, MAX_EXPLORE_STATIONS);
    let lastChangeUuid = '';
    try {
        lastChangeUuid = await fetchLatestChangeUuid();
    } catch {
        lastChangeUuid = '';
    }
    return {
        stations: loaded.stations,
        lastChangeUuid: lastChangeUuid || loaded.cursor,
        updatedAt: Date.now(),
    };
}

async function syncDefaultCatalog(): Promise<ICatalogStore> {
    const existing = readCatalog();
    if (!existing || existing.stations.length === 0) {
        const catalog = await fetchFullCatalog();
        writeCatalog(catalog);
        return catalog;
    }

    let cursor = existing.lastChangeUuid;
    if (!cursor) {
        try {
            cursor = await fetchLatestChangeUuid();
        } catch {
            throw new RadioBrowserRequestError('Unable to continue the radio catalog');
        }
        if (!cursor) return existing;
    }

    try {
        const catalog = await pullCatalogChanges({ ...existing, lastChangeUuid: cursor });
        writeCatalog(catalog);
        return catalog;
    } catch (error) {
        if (!isStaleCursor(error)) throw error;
        const catalog = await fetchFullCatalog();
        writeCatalog(catalog);
        return catalog;
    }
}

export function peekExploreStations(
    filters: IRadioStationFilters,
    requestedLimit = MAX_EXPLORE_STATIONS,
): IRadioExploreResult | null {
    const limit = clampExploreLimit(requestedLimit);
    if (!hasServerFilters(filters)) {
        const catalog = readCatalog();
        if (!catalog || catalog.stations.length === 0) return null;
        return {
            data: catalog.stations.slice(0, limit),
            fetchedAt: catalog.updatedAt,
        };
    }

    const key = filterSnapshotKey(filters, limit);
    const snapshot = readFilteredSnapshots().find((entry) => entry.key === key);
    if (snapshot) return { data: snapshot.stations, fetchedAt: snapshot.updatedAt };

    const catalog = readCatalog();
    if (!catalog) return null;
    const matched = catalog.stations.filter((station) => stationMatchesFilters(station, filters));
    if (matched.length === 0) return null;
    return { data: matched.slice(0, limit), fetchedAt: catalog.updatedAt };
}

export async function getExploreStations(
    filters: IRadioStationFilters,
    requestedLimit = MAX_EXPLORE_STATIONS,
): Promise<IRadioExploreResult> {
    const limit = clampExploreLimit(requestedLimit);
    if (!hasServerFilters(filters)) {
        const catalog = await syncDefaultCatalog();
        return { data: catalog.stations.slice(0, limit), fetchedAt: catalog.updatedAt };
    }

    const key = filterSnapshotKey(filters, limit);
    if (!readFilteredSnapshots().some((entry) => entry.key === key)) {
        const loaded = await fetchExploreMix(filters, limit);
        writeFilteredSnapshot(key, loaded.stations);
    }
    try {
        await syncDefaultCatalog();
    } catch (error) {
        const snapshot = readFilteredSnapshots().find((entry) => entry.key === key);
        if (!snapshot) throw error;
    }
    const snapshot = readFilteredSnapshots().find((entry) => entry.key === key);
    if (snapshot) return { data: snapshot.stations, fetchedAt: snapshot.updatedAt };
    const catalog = readCatalog();
    const matched =
        catalog?.stations.filter((station) => stationMatchesFilters(station, filters)) ?? [];
    if (!catalog || matched.length === 0) {
        throw new RadioBrowserRequestError('Unable to load Radio Browser explorer');
    }
    return { data: matched.slice(0, limit), fetchedAt: catalog.updatedAt };
}

export async function searchStations(
    filters: IRadioStationFilters,
    offset: number,
    limit = 40,
): Promise<IRadioStationSearchResult> {
    const path = buildStationSearchPath(filters, {
        order: 'clickcount',
        reverse: 'true',
        offset,
        limit,
    });
    const rows = await requestJson<IRadioBrowserStation[]>(path);
    if (!Array.isArray(rows)) throw new RadioBrowserRequestError('Invalid station list');

    return {
        data: rows.map(mapStation).filter((item): item is IRadioBrowserMusicItem => !!item),
        isEnd: rows.length < limit,
        nextOffset: offset + rows.length,
    };
}

async function loadFacets(): Promise<IRadioBrowserFacets> {
    const results = await Promise.allSettled([
        requestJson<IRadioBrowserFacetRecord[]>(
            buildPath('/json/countries', {
                order: 'stationcount',
                reverse: 'true',
                hidebroken: 'true',
            }),
        ),
        requestJson<IRadioBrowserFacetRecord[]>(
            buildPath('/json/languages', {
                order: 'stationcount',
                reverse: 'true',
                hidebroken: 'true',
            }),
        ),
        requestJson<IRadioBrowserFacetRecord[]>(
            buildPath('/json/tags', { order: 'stationcount', reverse: 'true', hidebroken: 'true' }),
        ),
    ]);

    if (results.every((result) => result.status === 'rejected')) {
        throw new RadioBrowserRequestError('Unable to load Radio Browser facets');
    }

    const valueOrEmpty = (result: PromiseSettledResult<IRadioBrowserFacetRecord[]>) =>
        result.status === 'fulfilled' ? result.value : [];

    return {
        countries: mapFacets(valueOrEmpty(results[0]), 'iso_3166_1'),
        languages: mapFacets(valueOrEmpty(results[1]), 'name'),
        tags: mapFacets(valueOrEmpty(results[2]), 'name'),
        partial: results.some((result) => result.status === 'rejected'),
    };
}

function isFacetOption(value: unknown): value is IRadioFacetOption {
    if (!value || typeof value !== 'object') return false;
    const option = value as Partial<IRadioFacetOption>;
    return (
        typeof option.value === 'string' &&
        typeof option.label === 'string' &&
        typeof option.count === 'number'
    );
}

export function peekFacets(): IRadioBrowserFacets | null {
    if (facetsMemory !== undefined) return facetsMemory;
    const parsed = readJsonStorage<Partial<IRadioBrowserFacets>>(FACETS_STORAGE_KEY);
    if (!parsed) {
        facetsMemory = null;
        return null;
    }
    const countries = Array.isArray(parsed.countries) ? parsed.countries.filter(isFacetOption) : [];
    const languages = Array.isArray(parsed.languages) ? parsed.languages.filter(isFacetOption) : [];
    const tags = Array.isArray(parsed.tags) ? parsed.tags.filter(isFacetOption) : [];
    facetsMemory =
        countries.length + languages.length + tags.length > 0
            ? { countries, languages, tags, partial: parsed.partial === true }
            : null;
    return facetsMemory;
}

function writeFacets(facets: IRadioBrowserFacets): void {
    facetsMemory = facets;
    writeJsonStorage(FACETS_STORAGE_KEY, facets);
}

let facetsProxySpec = '';

export function getFacets(force = false): Promise<IRadioBrowserFacets> {
    const proxySpec = getRadioProxySpec();
    if (force || proxySpec !== facetsProxySpec) {
        facetsPromise = null;
        facetsProxySpec = proxySpec;
    }
    if (!facetsPromise) {
        facetsPromise = loadFacets()
            .then((result) => {
                if (result.partial) facetsPromise = null;
                else writeFacets(result);
                return result;
            })
            .catch((error) => {
                facetsPromise = null;
                throw error;
            });
    }
    return facetsPromise;
}

const COUNTRY_TAG_STORAGE_KEY = 'radio-browser-country-tags:v2';
const COUNTRY_TAG_TTL_MS = 24 * 60 * 60 * 1000;
const COUNTRY_TAG_PAGE = 1000;

interface ICountryTagCacheEntry {
    tags: IRadioFacetOption[];
    updatedAt: number;
}

const countryTagMemory = new Map<string, ICountryTagCacheEntry>();
const countryTagRequests = new Map<string, Promise<IRadioFacetOption[]>>();

function readCountryTagCache(countryCode: string): ICountryTagCacheEntry | null {
    const cached = countryTagMemory.get(countryCode);
    if (cached) return cached;
    const stored = readJsonStorage<Record<string, ICountryTagCacheEntry>>(COUNTRY_TAG_STORAGE_KEY);
    const entry = stored?.[countryCode];
    if (!entry || !Array.isArray(entry.tags)) return null;
    const tags = entry.tags.filter(isFacetOption);
    if (tags.length === 0) return null;
    const next = { tags, updatedAt: entry.updatedAt };
    countryTagMemory.set(countryCode, next);
    return next;
}

function writeCountryTagCache(countryCode: string, tags: IRadioFacetOption[]): void {
    const entry = { tags, updatedAt: Date.now() };
    countryTagMemory.set(countryCode, entry);
    const stored =
        readJsonStorage<Record<string, ICountryTagCacheEntry>>(COUNTRY_TAG_STORAGE_KEY) ?? {};
    stored[countryCode] = entry;
    writeJsonStorage(COUNTRY_TAG_STORAGE_KEY, stored);
}

/** 已缓存的该国家分类数量。没有缓存时返回 null，不要拿全球数字顶上。 */
export function peekCountryTagCounts(countryCode: string): IRadioFacetOption[] | null {
    const code = countryCode.trim().toUpperCase();
    if (!code) return null;
    return readCountryTagCache(code)?.tags ?? null;
}

/**
 * 官方 /json/tags 是全球电台数。选了国家之后，分类上的数字必须是这个国家里的数量。
 * 按该国家的电台把分类数出来，并记住一天。
 */
export function getCountryTagCounts(countryCode: string): Promise<IRadioFacetOption[]> {
    const code = countryCode.trim().toUpperCase();
    const cached = readCountryTagCache(code);
    if (cached && Date.now() - cached.updatedAt < COUNTRY_TAG_TTL_MS) {
        return Promise.resolve(cached.tags);
    }
    const pending = countryTagRequests.get(code);
    if (pending) return pending;
    const request = countCountryTags(code)
        .then((tags) => {
            writeCountryTagCache(code, tags);
            countryTagRequests.delete(code);
            return tags;
        })
        .catch((error) => {
            countryTagRequests.delete(code);
            if (cached) return cached.tags;
            throw error;
        });
    countryTagRequests.set(code, request);
    return request;
}

async function countCountryTags(countryCode: string): Promise<IRadioFacetOption[]> {
    const counts = new Map<string, { label: string; count: number }>();
    let offset = 0;
    while (true) {
        const rows = await requestJson<IRadioBrowserStation[]>(
            buildPath('/json/stations/search', {
                countrycode: countryCode,
                hidebroken: 'true',
                limit: COUNTRY_TAG_PAGE,
                offset,
                order: 'name',
            }),
        );
        if (!Array.isArray(rows) || rows.length === 0) break;
        for (const row of rows) {
            const seen = new Set<string>();
            for (const part of normalizeText(row.tags).split(',')) {
                const label = part.trim();
                const value = label.toLowerCase();
                if (!value || seen.has(value)) continue;
                seen.add(value);
                const current = counts.get(value);
                if (current) current.count += 1;
                else counts.set(value, { label, count: 1 });
            }
        }
        offset += rows.length;
        if (rows.length < COUNTRY_TAG_PAGE) break;
    }
    return [...counts.entries()]
        .map(([value, item]) => ({ value, label: item.label, count: item.count }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** 按官方搜索接口取一页。不在本地截断总数，翻到短页才算结束。 */
export async function loadStationPage(
    filters: IRadioStationFilters,
    page: number,
    pageSize: number,
): Promise<{ data: IRadioBrowserMusicItem[]; isEnd: boolean }> {
    const offset = Math.max(0, page - 1) * pageSize;
    let rows: IRadioBrowserStation[];
    try {
        rows = await requestJson<IRadioBrowserStation[]>(
            buildStationSearchPath(filters, {
                order: 'votes',
                reverse: 'true',
                offset,
                limit: pageSize,
            }),
        );
    } catch (error) {
        if (isStaleCursor(error)) throw error;
        rows = await requestJson<IRadioBrowserStation[]>(
            buildStationSearchPath(filters, {
                order: 'clickcount',
                reverse: 'true',
                offset,
                limit: pageSize,
            }),
        );
    }
    if (!Array.isArray(rows)) {
        throw new RadioBrowserRequestError('Invalid station list');
    }
    return {
        data: rows.map(mapStation).filter((item): item is IRadioBrowserMusicItem => !!item),
        isEnd: rows.length < pageSize,
    };
}
