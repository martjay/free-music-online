import { useId, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import './index.scss';

type PageToken = number | 'gap';

function pageTokens(page: number, pageCount: number): PageToken[] {
    if (pageCount <= 7) {
        return Array.from({ length: pageCount }, (_, index) => index);
    }
    const visible = new Set<number>([0, pageCount - 1, page]);
    for (const delta of [-2, -1, 1, 2]) {
        const next = page + delta;
        if (next >= 0 && next < pageCount) visible.add(next);
    }
    const sorted = [...visible].sort((left, right) => left - right);
    const tokens: PageToken[] = [];
    for (let index = 0; index < sorted.length; index += 1) {
        const value = sorted[index] ?? 0;
        const previous = sorted[index - 1];
        if (previous != null && value - previous > 1) tokens.push('gap');
        tokens.push(value);
    }
    return tokens;
}

export function ListPager({
    page,
    pageCount,
    onChange,
}: {
    page: number;
    pageCount: number;
    onChange: (page: number) => void;
}) {
    const { t } = useTranslation();
    const jumpId = useId();
    const [draft, setDraft] = useState('');
    const safeCount = Math.max(1, pageCount);
    const safePage = Math.min(Math.max(page, 0), safeCount - 1);
    const tokens = pageTokens(safePage, safeCount);
    const atStart = safePage <= 0;
    const atEnd = safePage >= safeCount - 1;

    const go = (next: number) => {
        if (next < 0 || next >= safeCount || next === safePage) return;
        onChange(next);
    };

    const jump = (event: FormEvent) => {
        event.preventDefault();
        const next = Number(draft);
        if (!Number.isInteger(next) || next < 1 || next > safeCount) return;
        setDraft('');
        go(next - 1);
    };

    return (
        <nav
            className="list-pager"
            aria-label={t('netease.page_status', { page: safePage + 1, pages: safeCount })}
        >
            <button
                type="button"
                className="list-pager__btn"
                disabled={atStart}
                onClick={() => go(0)}
            >
                {t('netease.page_first')}
            </button>
            <button
                type="button"
                className="list-pager__btn"
                disabled={atStart}
                onClick={() => go(safePage - 1)}
            >
                {t('netease.page_prev')}
            </button>
            {tokens.map((token, index) =>
                token === 'gap' ? (
                    <span key={`gap-${index}`} className="list-pager__gap" aria-hidden="true">
                        …
                    </span>
                ) : (
                    <button
                        key={token}
                        type="button"
                        className="list-pager__page"
                        aria-current={token === safePage ? 'page' : undefined}
                        onClick={() => go(token)}
                    >
                        {token + 1}
                    </button>
                ),
            )}
            <button
                type="button"
                className="list-pager__btn"
                disabled={atEnd}
                onClick={() => go(safePage + 1)}
            >
                {t('netease.page_next')}
            </button>
            <button
                type="button"
                className="list-pager__btn"
                disabled={atEnd}
                onClick={() => go(safeCount - 1)}
            >
                {t('netease.page_last')}
            </button>
            <span className="list-pager__status">
                {t('netease.page_status', { page: safePage + 1, pages: safeCount })}
            </span>
            <form className="list-pager__jump" onSubmit={jump}>
                <label className="list-pager__jump-label" htmlFor={jumpId}>
                    {t('netease.page_jump')}
                </label>
                <input
                    id={jumpId}
                    className="list-pager__jump-input"
                    inputMode="numeric"
                    value={draft}
                    disabled={safeCount <= 1}
                    onChange={(event) => setDraft(event.target.value.replace(/\D/g, ''))}
                />
                <button type="submit" className="list-pager__btn" disabled={safeCount <= 1}>
                    {t('netease.page_go')}
                </button>
            </form>
        </nav>
    );
}

export function ListPagerBar(props: {
    page: number;
    pageCount: number;
    onChange: (page: number) => void;
}) {
    return (
        <div className="list-pager-bar">
            <ListPager {...props} />
        </div>
    );
}
